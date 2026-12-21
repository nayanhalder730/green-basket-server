import Product from "../models/Product.js";
import Store from "../models/Store.js";

const PRODUCT_PROJECTION =
  "name category description price discountPrice unit stock storeId";
const SEARCH_TERM_LIMIT = 12;
const AVAILABLE_CANDIDATE_LIMIT = 16;
const UNAVAILABLE_CANDIDATE_LIMIT = 8;
const INGREDIENT_CANDIDATE_LIMIT = 60;
const STOP_WORDS = new Set([
  "about",
  "and",
  "are",
  "can",
  "for",
  "from",
  "give",
  "help",
  "how",
  "list",
  "make",
  "meal",
  "meals",
  "please",
  "recommend",
  "suggest",
  "the",
  "this",
  "what",
  "with",
  "weekly",
]);

function getId(value) {
  if (value === null || value === undefined) return null;
  return String(value._id ?? value.id ?? value);
}

function getSearchTerms(text) {
  if (typeof text !== "string") return [];

  return [
    ...new Set(
      (text.match(/[\p{L}\p{N}]{2,}/gu) || [])
        .map((term) => term.toLowerCase())
        .filter((term) => !STOP_WORDS.has(term))
    ),
  ].slice(0, SEARCH_TERM_LIMIT);
}

function getSearchString(text) {
  const terms = getSearchTerms(text);
  return terms.length > 0 ? terms.join(" ") : null;
}

async function getActiveStoreIds() {
  const ids = await Store.distinct("_id", { isActive: true });
  return (ids || []).filter(Boolean);
}

async function loadActiveStores(products) {
  const storeIds = [
    ...new Set(
      (products || [])
        .map((product) => getId(product.storeId))
        .filter(Boolean)
    ),
  ];
  if (storeIds.length === 0) return new Map();

  const stores = await Store.find({
    _id: { $in: storeIds },
    isActive: true,
  })
    .select("_id name slug")
    .lean();

  return new Map((stores || []).map((store) => [getId(store), store]));
}

function toCatalogProduct(product, stores, { truncateDescription = false } = {}) {
  const id = getId(product);
  const storeId = getId(product.storeId);
  const store = stores.get(storeId);

  if (
    !id ||
    !store ||
    !Number.isSafeInteger(product.stock) ||
    product.stock < 0 ||
    typeof product.name !== "string" ||
    typeof product.category !== "string" ||
    typeof product.description !== "string" ||
    typeof product.unit !== "string" ||
    !Number.isFinite(product.price)
  ) {
    return null;
  }

  return {
    id,
    name: product.name,
    category: product.category,
    description: truncateDescription
      ? product.description.slice(0, 240)
      : product.description,
    price: product.price,
    discountPrice:
      typeof product.discountPrice === "number"
        ? product.discountPrice
        : null,
    unit: product.unit,
    stock: product.stock,
    store: {
      id: getId(store),
      name: store.name,
      slug: store.slug,
    },
  };
}

async function findRelevantProducts(searchText, stockFilter, limit) {
  const search = getSearchString(searchText);
  if (!search) return [];

  const activeStoreIds = await getActiveStoreIds();
  if (activeStoreIds.length === 0) return [];

  return Product.find({
    isActive: true,
    storeId: { $in: activeStoreIds },
    stock: stockFilter,
    $text: { $search: search },
  })
    .select(PRODUCT_PROJECTION)
    .sort({ score: { $meta: "textScore" } })
    .limit(limit)
    .lean();
}

async function findAvailableProductsByCategories(categories) {
  const normalizedCategories = [
    ...new Set(categories.filter((category) => typeof category === "string")),
  ];
  if (normalizedCategories.length === 0) return [];

  const activeStoreIds = await getActiveStoreIds();
  if (activeStoreIds.length === 0) return [];

  return Product.find({
    isActive: true,
    storeId: { $in: activeStoreIds },
    stock: { $gt: 0 },
    category: { $in: normalizedCategories },
  })
    .select(PRODUCT_PROJECTION)
    .sort({ createdAt: -1 })
    .limit(AVAILABLE_CANDIDATE_LIMIT)
    .lean();
}

export async function getAssistantCatalogContext({ message, history }) {
  const historyText = (history || [])
    .filter((entry) => entry.role === "user")
    .map((entry) => entry.content)
    .join(" ");
  const searchText = `${historyText} ${message}`;

  const [availableDocs, unavailableDocs] = await Promise.all([
    findRelevantProducts(
      searchText,
      { $gt: 0 },
      AVAILABLE_CANDIDATE_LIMIT
    ),
    findRelevantProducts(searchText, 0, UNAVAILABLE_CANDIDATE_LIMIT),
  ]);

  const categoryAlternatives = await findAvailableProductsByCategories(
    unavailableDocs.map((product) => product.category)
  );
  const uniqueAvailableDocs = [
    ...new Map(
      [...availableDocs.slice(0, 8), ...categoryAlternatives, ...availableDocs]
        .map((product) => [getId(product), product])
        .filter(([id]) => id)
    ).values(),
  ].slice(0, AVAILABLE_CANDIDATE_LIMIT);

  const stores = await loadActiveStores([
    ...uniqueAvailableDocs,
    ...unavailableDocs,
  ]);

  return {
    availableProducts: uniqueAvailableDocs
      .map((product) =>
        toCatalogProduct(product, stores, { truncateDescription: true })
      )
      .filter(Boolean),
    unavailableProducts: unavailableDocs
      .map((product) =>
        toCatalogProduct(product, stores, { truncateDescription: true })
      )
      .filter(Boolean),
  };
}

function normalizeNameTokens(value) {
  return getSearchTerms(value);
}

function findBestIngredientProduct(name, candidates) {
  const ingredientTokens = normalizeNameTokens(name);
  if (ingredientTokens.length === 0) return null;

  const matches = candidates
    .map((product) => {
      const productTokens = new Set(normalizeNameTokens(product.name));
      const overlap = ingredientTokens.filter((token) =>
        productTokens.has(token)
      ).length;
      const score = overlap / ingredientTokens.length;
      return { product, score };
    })
    .filter(({ score }) => score >= 0.5)
    .sort(
      (left, right) =>
        Number(right.product.stock > 0) - Number(left.product.stock > 0) ||
        right.score - left.score ||
        right.product.stock - left.product.stock
    );

  return matches[0]?.product ?? null;
}

function mapIngredient(ingredient, candidates) {
  const match = findBestIngredientProduct(ingredient.name, candidates);
  return {
    name: ingredient.name,
    quantity: ingredient.quantity,
    availability: match
      ? match.stock > 0
        ? "available"
        : "out_of_stock"
      : "not_listed",
    product: match,
  };
}

export async function hydrateAssistantResponse(response, catalogue) {
  const availableCandidateIds = new Set(
    catalogue.availableProducts.map((product) => product.id)
  );
  const candidateIds = new Set([
    ...availableCandidateIds,
    ...catalogue.unavailableProducts.map((product) => product.id),
  ]);

  const recommendationIds = response.recommendations
    .map((item) => item.productId)
    .filter((id) => availableCandidateIds.has(id));
  const unavailableIds = [
    ...new Set([
      ...response.unavailableProductIds,
      ...response.alternatives.map((item) => item.unavailableProductId),
      ...response.alternatives.map((item) => item.productId),
      ...response.recommendations.map((item) => item.productId),
    ]),
  ].filter((id) => candidateIds.has(id));
  const alternativeIds = response.alternatives.flatMap((item) => [
    item.unavailableProductId,
    item.productId,
  ]);
  const selectedIds = [
    ...new Set(
      [...recommendationIds, ...unavailableIds, ...alternativeIds].filter(
        (id) => candidateIds.has(id)
      )
    ),
  ];

  const referencedProducts =
    selectedIds.length > 0
      ? await Product.find({
          _id: { $in: selectedIds },
          isActive: true,
          stock: { $gte: 0 },
        })
          .select(PRODUCT_PROJECTION)
          .lean()
      : [];
  const referencedStores = await loadActiveStores(referencedProducts);
  const referencedById = new Map(
    referencedProducts
      .map((product) => toCatalogProduct(product, referencedStores))
      .filter(Boolean)
      .map((product) => [product.id, product])
  );

  const recommendations = response.recommendations
    .filter((item) => availableCandidateIds.has(item.productId))
    .map((item) => ({
      product: referencedById.get(item.productId),
      reason: item.reason,
    }))
    .filter((item) => item.product && item.product.stock > 0);
  const unavailableProducts = unavailableIds
    .map((id) => referencedById.get(id))
    .filter((product) => product && product.stock === 0);
  const unavailableById = new Map(
    unavailableProducts.map((product) => [product.id, product])
  );
  const alternatives = response.alternatives
    .filter(
      (item) =>
        unavailableById.has(item.unavailableProductId) &&
        availableCandidateIds.has(item.productId)
    )
    .map((item) => ({
      unavailableProduct: unavailableById.get(item.unavailableProductId),
      product: referencedById.get(item.productId),
      reason: item.reason,
    }))
    .filter((item) => item.product && item.product.stock > 0);

  const ingredients = [
    ...response.meals.flatMap((meal) => meal.ingredients),
    ...response.groceryList,
  ];
  const ingredientSearch = [
    ...new Set(
      ingredients.flatMap((ingredient) => normalizeNameTokens(ingredient.name))
    ),
  ]
    .slice(0, 30)
    .join(" ");
  const ingredientDocs = ingredientSearch
    ? await findRelevantProducts(
        ingredientSearch,
        { $gte: 0 },
        INGREDIENT_CANDIDATE_LIMIT
      )
    : [];
  const ingredientStores = await loadActiveStores(ingredientDocs);
  const ingredientProducts = ingredientDocs
    .map((product) => toCatalogProduct(product, ingredientStores))
    .filter(Boolean);

  return {
    reply: response.reply,
    recommendations,
    unavailableProducts,
    alternatives,
    meals: response.meals.map((meal) => ({
      name: meal.name,
      description: meal.description,
      ingredients: meal.ingredients.map((ingredient) =>
        mapIngredient(ingredient, ingredientProducts)
      ),
    })),
    groceryList: response.groceryList.map((ingredient) =>
      mapIngredient(ingredient, ingredientProducts)
    ),
  };
}
