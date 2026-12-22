const PRODUCT_SORT_OPTIONS = Object.freeze({
  newest: Object.freeze({ createdAt: -1 }),
  featured: Object.freeze({ isFeatured: -1, createdAt: -1 }),
  price_asc: Object.freeze({ price: 1, createdAt: -1 }),
  price_desc: Object.freeze({ price: -1, createdAt: -1 }),
  name_asc: Object.freeze({ name: 1 }),
  name_desc: Object.freeze({ name: -1 }),
});

export default PRODUCT_SORT_OPTIONS;
