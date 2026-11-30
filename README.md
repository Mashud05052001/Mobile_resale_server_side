# 📱 Mobile Vend — Server

REST API for **Mobile Vend**, a second-hand mobile phone marketplace. Built with Node.js, Express, MongoDB, JWT and Stripe, and deployed on Vercel.

| | Link |
|---|---|
| 🖥️ Live API | https://server-side-mobile-vend.vercel.app |
| 🩺 Health check | https://server-side-mobile-vend.vercel.app/health |
| 🌐 Client repository | https://github.com/Mashud05052001/Mobile_resale_client_side |
| 🌐 Live website | https://mashud05052001.github.io/Mobile_resale_client_side/ |

---

## Demo accounts

Password for all: **`MobileVend#2026`** — see the [client README](https://github.com/Mashud05052001/Mobile_resale_client_side#demo-accounts) for details.

| Role | Email |
|---|---|
| Admin | `mv.admin@example.com` |
| Seller | `mv.seller1@example.com`, `mv.seller2@example.com`, `mv.seller3@example.com` |
| Buyer | `mv.buyer1@example.com`, `mv.buyer2@example.com` |

Payments run in demo mode (`PAYMENT_MODE=demo`): use card `4242 4242 4242 4242`, any future date and any CVC.

---

## Features

- Users (buyers, sellers, admins) with JWT-protected routes and role checks
- Brand categories (created automatically when the database is empty)
- Phone listings: add, delete, promote (advertise), report
- Orders (bookings), wishlist and Stripe payments
- Admin tools: list and delete buyers and sellers, verify sellers, handle reported items
- Image uploads stored in MongoDB and served from `/images/:id`
- Demo payment mode for testing without Stripe
- Every error returns JSON (`{ "message": "..." }`) instead of crashing the server

## Tech stack

Node.js · Express · MongoDB (native driver) · JSON Web Token · Stripe · dotenv · CORS · Vercel

---

## Environment variables

Create a `.env` file (or set these in **Vercel → Project → Settings → Environment Variables**):

| Variable | Required | Description |
|---|---|---|
| `MONGODB_URI` | ✅ | Full MongoDB connection string, e.g. `mongodb+srv://user:pass@cluster0.xxxxx.mongodb.net/?retryWrites=true&w=majority` |
| `Jwt_Random_Bytes` | ✅ | Secret used to sign JWTs (any long random string) |
| `Stripe_Secret` | for real payments | Stripe secret key (`sk_test_...`) |
| `PAYMENT_MODE` | optional | `demo` completes payments without Stripe (default when `Stripe_Secret` is unset); `stripe` uses Stripe |
| `FIREBASE_API_KEY` | recommended | The Firebase web API key. When set, `/jwt` only issues a token to a caller who sends a valid Firebase ID token for that email |
| `ADMIN_EMAILS` | optional | Comma-separated emails that get admin rights, e.g. `you@gmail.com` |
| `DB_NAME` | optional | Database name (default `mobile_vend`) |

The older `Mongodb_Username` / `Mongodb_Password` variables still work if you also set `Mongodb_Cluster` (e.g. `cluster0.xxxxx.mongodb.net`), but `MONGODB_URI` is simpler.

See [.env.example](.env.example).

---

## Run locally

```bash
git clone https://github.com/Mashud05052001/Mobile_resale_server_side.git
cd Mobile_resale_server_side
npm install
# create .env (see above)
npm run start-dev   # with nodemon, or: npm start
```

The server runs on http://localhost:5000.

---

## API

`🔒` = needs `Authorization: bearer <token>` (get a token from `/jwt`).

| Method | Route | Description |
|---|---|---|
| GET | `/` | Server status text |
| GET | `/health` | Server and database status |
| GET | `/jwt?email=` | Issue a JWT (send `Authorization: bearer <Firebase ID token>`) |
| POST | `/images` | Upload an image: `{ "image": "data:image/jpeg;base64,..." }` (max 2 MB) → `{ url }` |
| GET | `/images/:id` | Serve an uploaded image |
| POST | `/users` | Save a new user (ignored if already saved) |
| GET 🔒 | `/users?email=&joinfrom=` | One user by email and sign-in provider |
| GET 🔒 | `/users?id=` | One user by id |
| GET 🔒 | `/users?need=seller` / `?need=buyer` | All sellers / buyers (admin) |
| PUT 🔒 | `/users?id=` | Verify a seller (admin) |
| DELETE 🔒 | `/users?id=` | Delete a user (admin) |
| GET | `/categories` | All brand categories |
| GET | `/allPhones` | All phones (`?need=promoteItems`, `?id=<sellerId>`, `?condition=report`) |
| POST 🔒 | `/allPhones` | Add a phone (seller) |
| PATCH 🔒 | `/allPhones?promot=<id>` | Promote a phone (its seller only; not when sold) |
| PATCH 🔒 | `/allPhones?id=<id>` | Report a phone |
| DELETE 🔒 | `/allPhones?id=` | Delete a phone (seller or admin) |
| GET 🔒 | `/getAllPhones?sellerId=` | A seller's sold phones (seller) |
| GET 🔒 | `/singleCategory/:id` | Phones in a category |
| GET | `/singlePhone/:id` | One phone |
| GET / POST / DELETE 🔒 | `/orders` | A user's orders |
| GET / POST / DELETE 🔒 | `/wiseList` | A user's wishlist |
| POST | `/create-payment-intent` | Create a Stripe payment intent (or a demo one in demo mode) |
| POST 🔒 | `/payments` | Record a payment and mark the phone sold |

---

## Deployment (Vercel)

`vercel.json` deploys `index.js` with `@vercel/node`. Set the environment variables above in Vercel, then redeploy. If the Vercel project is connected to this GitHub repository, every push to `main` deploys automatically.

---

## Author

**Mashudur Rahman Mahi**

- [GitHub](https://github.com/Mashud05052001)
- [Facebook](https://www.facebook.com/profile.php?id=100011564174412)
- [Instagram](https://www.instagram.com/m_r_mahi_05_/)
