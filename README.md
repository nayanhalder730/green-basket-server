# GreenBasket — Server

GreenBasket is a multi-role grocery marketplace project based on Assignment-10 Category 07. This repository contains its Express API and MongoDB-backed services. Customers use the API to browse stores and products, manage a cart, place orders, and check payment and order status. Store managers manage their assigned store's catalogue and fulfillment. Admins manage marketplace stores, products, and manager accounts and inspect orders, transactions, contact messages, and dashboard statistics.

The frontend is maintained separately in the [GreenBasket client repository](https://github.com/nayanhalder730/green-basket-client).

## Live links

- **Live backend API:** <https://green-basket-server-nu.vercel.app/>
- **API health endpoint:** <https://green-basket-server-nu.vercel.app/api/health>
- **Database readiness endpoint:** <https://green-basket-server-nu.vercel.app/api/health/ready>
- **Live frontend:** <https://green-basket-client-black.vercel.app/>
- **Server repository:** <https://github.com/nayanhalder730/green-basket-server>
- **Client repository:** <https://github.com/nayanhalder730/green-basket-client>

## Implemented API capabilities

- Customer registration and login, Google OAuth, authenticated profile updates, logout, and refresh-token rotation.
- Password reset requests and one-time reset links sent through Resend when configured.
- Public active-store and active-product catalogue endpoints with search, filters, sorting, and pagination.
- Customer carts backed by MongoDB and server-calculated prices.
- Customer checkout using Cash on Delivery or Stripe Checkout, buy-now checkout, checkout quotes, order history, invoices, and eligible cancellation.
- Store Manager store profile, product, and order fulfillment operations scoped to the assigned store.
- Admin manager account, store, product, order monitoring, transaction, contact-message, and dashboard statistics APIs.
- Public contact message submission with persistent storage and admin review.
- Authenticated image uploads validated by file signature and forwarded to ImageBB when configured.
- Rate-limited Gemini grocery assistant endpoint with catalogue-grounded product recommendations.
- `GET /api/health` liveness status endpoint and `GET /api/health/ready` database readiness endpoint.

Provider integrations are implemented behind configuration checks. Live credentials and external service behavior are managed outside this repository; automated tests mock provider calls, and live provider integrations should be verified separately.

## Technology

- Node.js `>=22`, native ECMAScript modules, and Express `^5.3.0`.
- MongoDB through Mongoose `^9.13.6`.
- `jsonwebtoken`, `bcryptjs`, `cookie-parser`, `cors`, and `dotenv`.
- `stripe`, `google-auth-library`, `@google/genai`, `multer`, and `axios`.
- Node.js built-in test runner (`node --test`).

### Important npm packages

Verified from `package.json`:

- **Runtime:** `express`, `mongoose`, `jsonwebtoken`, `bcryptjs`, `cookie-parser`, `cors`, `dotenv`, `stripe`, `google-auth-library`, `@google/genai`, `multer`, `axios`.
- **Development:** `nodemon`.

## Requirements

- Node.js 22 or newer and npm.
- A MongoDB instance and connection string.
- Valid access and refresh JWT secrets.
- Optional provider credentials for Google OAuth, Stripe, Resend email, ImageBB uploads, and Gemini assistant requests.

## Installation and running

From this repository directory:

```bash
npm install
```

Copy `.env.example` to `.env`, then set local values for the required MongoDB URI and JWT secrets. The example contains placeholders, not usable credentials. Keep `.env` private and untracked.

PowerShell:

```powershell
Copy-Item .env.example .env
```

POSIX shell:

```sh
cp .env.example .env
```

Start the API in development mode or run the production start script:

```bash
npm run dev
# or
npm start
```

The default port is `5000`. The API allows the client origin configured by `CLIENT_URL` (default `http://localhost:3000`). Use `http://localhost:5000/api/health` for the local liveness endpoint and `http://localhost:5000/api/health/ready` for database readiness.

## Environment configuration

Start from `.env.example`. It contains placeholders only and documents the supported baseline values:

| Variable | Purpose |
| --- | --- |
| `PORT`, `NODE_ENV` | Listen port and runtime mode. |
| `MONGODB_URI` | MongoDB connection string. |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Required signing secrets. Use strong private values. |
| `JWT_ACCESS_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN` | Token lifetimes; defaults are `15m` and `7d`. |
| `CLIENT_URL` | Allowed browser origin and payment/reset return base URL. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` | Google OAuth configuration. |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CURRENCY` | Stripe Checkout and webhook verification; supported currency is `usd`. |
| `RESEND_API_KEY`, `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME` | Password-reset email delivery. |
| `GEMINI_API_KEY` | Grocery assistant provider access. |
| `DELIVERY_FEE` | Server-side delivery fee; default is `60`. |
| `IMAGEBB_API_KEY` | Server-only ImageBB upload proxy key. |

`IMAGEBB_API_KEY` is listed in `.env.example` for the ImageBB upload proxy. Replace its placeholder in the private local `.env` to enable uploads. `SERVER_URL` is optional; Google OAuth falls back to localhost when it is absent. Provider settings can remain unset if the corresponding integration is not being used. Never commit real environment values or expose them in documentation.

## API route overview

All routes are mounted by `src/app.js` under `/api`.

| Prefix | Purpose |
| --- | --- |
| `/api/auth` | Registration, login, logout, refresh, current user/profile, Google OAuth, and password reset. |
| `/api/stores` | Public store catalogue, admin store management, and Store Manager's assigned store profile. |
| `/api/products` | Public product catalogue, Store Manager products, and admin product writes under `/admin`. |
| `/api/cart` | Authenticated customer's cart and item operations. |
| `/api/orders` | Customer orders, buy-now orders, checkout quotes, invoices, and cancellation; Store Manager order list, details, status updates, and `dashboard-stats` under `/store`. |
| `/api/payments` | Stripe Checkout, buy-now Checkout Session, customer payment return checks, and the Stripe webhook. |
| `/api/ai` | Rate-limited grocery assistant. |
| `/api/uploads` | Authenticated, role-checked image upload. |
| `/api/contact` | Public contact message submission (rate-limited). |
| `/api/admin/orders` | Read-only admin order monitoring. |
| `/api/admin/dashboard` | Admin statistics. |
| `/api/admin/transactions` | `GET /api/admin/transactions` lists persisted Order payment records. Requires an authenticated Admin; supports validated payment-status filtering and server-side pagination. |
| `/api/admin/managers` | Admin Store Manager account management. |
| `/api/admin/stores` | Admin store listing and detail. |
| `/api/admin/products` | Admin product listing and detail. |
| `/api/admin/contact-messages` | Admin contact message listing. |
| `/api/health` | API liveness health status. |
| `/api/health/ready` | Database readiness check (`503` if MongoDB is unavailable). |

The exact supported methods and request fields are defined in `src/routes/` and their controllers. The API returns JSON envelopes with `success`, optional `message`, and `data` or `errors` fields.

## Authentication and authorization

The API uses custom JWT access and refresh tokens in HTTP-only cookies (and supports Bearer access tokens for API clients). Refresh tokens are stored as hashes and rotated. Public registration only creates customer accounts; admins create Store Manager accounts. Authorization middleware checks active users and role permissions, and Store Manager operations are restricted to the assigned store. Browser requests must include credentials, and the client does this through its shared API wrapper. Password hashes and refresh/reset token data are not returned in public user responses.

### Secure account provisioning

Public registration creates customer accounts only. There is no public or built-in first-Admin registration or seed command. For initial Admin provisioning, an authorized deployment operator should use a one-time, reviewed server-side script in a trusted environment: connect using a restricted MongoDB operator credential, confirm no initial Admin is already provisioned, obtain the chosen password through a hidden prompt or password manager, hash it with the project's `User.hashPassword` method, and create one active `admin` user with the intended name and unique email. Verify login through the normal API, then remove the temporary script and its credentials and restrict ongoing database access. Do not put the password in source, shell history, logs, or documentation; never store plaintext or expose database access to the browser. There is no script for this procedure in the repository, so the deployment operator must review and implement the temporary procedure before provisioning.

After login, the Admin creates a Store Manager through `POST /api/admin/managers` and assigns that manager while creating a store through the Admin store API (`POST /api/stores`). The server requires the manager to be active and unassigned, and keeps `Store.managerId` and `User.assignedStoreId` consistent. Deliver the generated initial password privately; the manager can later use the existing password-reset flow. The personal profile endpoint does not change passwords. No demo accounts or credentials are supplied by this repository.

## Integrations and limitations

- **Stripe:** Checkout and webhook code are implemented. Set valid Stripe secrets and `CLIENT_URL`; webhook signature verification uses the raw request body. Configure the production webhook endpoint in the Stripe dashboard before accepting live payments.
- **Google OAuth:** OAuth routes and ID-token verification are implemented. Configure Google client credentials and a matching callback URL before use.
- **Resend:** Password reset email delivery is implemented and requires the API key and sender settings. It is unavailable when those settings are missing or placeholders.
- **ImageBB:** Upload proxy and input validation are implemented. Configure the server-only `IMAGEBB_API_KEY` as described above.
- **Gemini:** The assistant endpoint and structured response handling are implemented. A valid `GEMINI_API_KEY` is needed; automated tests mock provider calls, and live integration should be verified independently.
- **Deployment:** The API is deployed at <https://green-basket-server-nu.vercel.app/>; health and readiness endpoints are available at `/api/health` and `/api/health/ready`. Provider credentials and dashboard settings are managed outside the repository.

## Tests

Run the complete backend test suite:

```bash
npm test
```

Tests use Node's built-in runner and mocks for database and provider interactions; they do not require live MongoDB, payment, email, image hosting, Google, or Gemini credentials.

## Security notes

- Never commit `.env` or put provider keys in frontend `NEXT_PUBLIC_*` variables.
- Replace placeholder JWT values with strong secrets before starting an environment that handles real accounts.
- Configure `CLIENT_URL` to the exact trusted frontend origin.
- Keep Stripe webhook secrets and provider credentials server-side.
- Public registration does not accept privileged account creation; admin and Store Manager access is enforced by server middleware.
- Rate limits are in-memory and process-local, so they are not a distributed rate-limiting solution.

## Production deployment checklist

Before production traffic or configuration changes, complete and verify these steps:

- **Backend host:** deploy this Node.js service on a supported Node 22+ host, configure the start command `npm start`, set `NODE_ENV=production` and a private `PORT` as required by the host, and keep logs free of credentials and personal data.
- **MongoDB:** create a production database and least-privilege application user, use the provider's TLS connection string as `MONGODB_URI`, restrict network access to the API host, and configure backups/retention in the MongoDB dashboard.
- **Origins and cookies:** set `CLIENT_URL` to the exact HTTPS frontend origin. Production cookies are secure and HTTP-only; both deployments must use HTTPS and allow credentialed requests only between the configured origins.
- **JWT:** configure distinct, high-entropy private `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` values through the host's secret manager. Never place them in frontend configuration.
- **Google OAuth:** set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_CALLBACK_URL`; add the exact callback URL and authorized frontend origin in the Google Cloud OAuth client dashboard.
- **Stripe:** set live-mode `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `STRIPE_CURRENCY=usd`. In the Stripe dashboard, create a production webhook for `https://<api-host>/api/payments/webhook`, subscribe it to the events handled by this service, and store that endpoint's signing secret in the host secret manager. Confirm `CLIENT_URL` points at the production frontend. No payment or webhook is created by this checklist.
- **Gemini:** configure `GEMINI_API_KEY` in the backend host secret manager and confirm the selected Google AI project/API access and quota in its dashboard.
- **Resend:** configure `RESEND_API_KEY`, `EMAIL_FROM_ADDRESS`, and `EMAIL_FROM_NAME`; verify the sending domain/address and DNS records in the Resend dashboard.
- **ImageBB:** configure server-only `IMAGEBB_API_KEY` in the host secret manager. Never expose it as a `NEXT_PUBLIC_*` value.
- **Health checks:** configure the host's HTTP health check to `GET /api/health` (and database readiness monitoring to `GET /api/health/ready`) and verify HTTP 200 after startup.
- **Frontend:** deploy the client separately and configure its public `NEXT_PUBLIC_API_URL` to the HTTPS API origin. This is browser-visible configuration, not a secret. Confirm the host's build/start commands are `npm run build` and `npm run start`.
- **Accounts and operations:** provision the initial Admin using the secure procedure above, create/assign managers, verify role restrictions, and arrange monitoring, backups, incident response, and credential rotation before opening access.

Provider dashboard settings, production DNS, credentials, database configuration, webhook delivery, and live provider behavior remain managed outside this repository and should be verified by the deployment operator.
