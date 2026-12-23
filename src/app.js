import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { connectDB } from "./config/db.js";
import ApiError from "./utils/ApiError.js";
import { databaseConnectionMiddleware } from "./middleware/databaseConnectionMiddleware.js";
import authRoutes from "./routes/authRoutes.js";
import storeRoutes from "./routes/storeRoutes.js";
import productRoutes from "./routes/productRoutes.js";
import cartRoutes from "./routes/cartRoutes.js";
import orderRoutes from "./routes/orderRoutes.js";
import adminOrderRoutes from "./routes/adminOrderRoutes.js";
import adminDashboardRoutes from "./routes/adminDashboardRoutes.js";
import adminManagerRoutes from "./routes/adminManagerRoutes.js";
import adminStoreRoutes from "./routes/adminStoreRoutes.js";
import adminProductRoutes from "./routes/adminProductRoutes.js";
import adminTransactionRoutes from "./routes/adminTransactionRoutes.js";
import adminContactMessagesRoutes from "./routes/adminContactMessagesRoutes.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import aiRoutes from "./routes/aiRoutes.js";
import uploadRoutes from "./routes/uploadRoutes.js";
import contactRoutes from "./routes/contactRoutes.js";
import { stripeWebhook } from "./controllers/paymentController.js";

const app = express();

app.set("trust proxy", 1);

app.use(
  cors({
    origin: process.env.CLIENT_URL || "http://localhost:3000",
    credentials: true,
  })
);

const DATABASE_UNAVAILABLE_MESSAGE =
  "Database service is temporarily unavailable. Please try again later.";

// Keep liveness independent of MongoDB so the platform can still observe the
// Express process when the database is unavailable.
app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    status: "ok",
    environment: process.env.NODE_ENV || "development",
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/health/ready", async (_req, res, next) => {
  try {
    await connectDB();
    return res.status(200).json({
      success: true,
      status: "ready",
      database: "connected",
    });
  } catch {
    return next(new ApiError(503, DATABASE_UNAVAILABLE_MESSAGE));
  }
});

// Local src/server.js connects before listen(). Vercel invokes this exported
// app directly, so ensure a shared MongoDB connection before API handlers run.
app.use(databaseConnectionMiddleware);

// Stripe requires the exact unparsed body to verify webhook signatures.
app.post(
  "/api/payments/webhook",
  express.raw({ type: "application/json" }),
  stripeWebhook
);

app.use(express.json());
app.use(cookieParser());

app.use("/api/auth", authRoutes);
app.use("/api/stores", storeRoutes);
app.use("/api/products", productRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/uploads", uploadRoutes);
app.use("/api/contact", contactRoutes);
app.use("/api/admin/orders", adminOrderRoutes);
app.use("/api/admin/dashboard", adminDashboardRoutes);
app.use("/api/admin/managers", adminManagerRoutes);
app.use("/api/admin/stores", adminStoreRoutes);
app.use("/api/admin/products", adminProductRoutes);
app.use("/api/admin/transactions", adminTransactionRoutes);
app.use("/api/admin/contact-messages", adminContactMessagesRoutes);

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

// Global error handler
app.use((err, req, res, _next) => {
  const statusCode = err.statusCode || err.status || 500;
  const message = err.message || "Internal server error";

  if (statusCode >= 500 && process.env.NODE_ENV !== "production") {
    console.error(err);
  }

  res.status(statusCode).json({
    success: false,
    message,
    ...(err.errors ? { errors: err.errors } : {}),
  });
});

export default app;
