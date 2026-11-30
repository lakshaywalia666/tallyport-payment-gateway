# Tallyport 0.2
A multi-merchant INR checkout for direct UPI and bank transfers, with optional Razorpay and Stripe connections. A merchant can join an operator’s installation or deploy the same software independently. Direct transfers go to the merchant’s own receiving account. Tallyport adds no transaction fee. Operators pay their infrastructure costs and their providers’ applicable fees.

## Run on your computer
Use Node.js 24 and pnpm 11.25.0. From the project directory:
~~~sh
pnpm install --frozen-lockfile
pnpm test
node server.mjs
~~~
Open http://127.0.0.1:3000/signup. Create an account and complete **Receiving details**. The canonical URL matters for browser cookies, passkeys and origin checks. Node stores SQLite records and the profile encryption key in `data/`. Keep that directory private.

## Connect a website
* **Static websites** — create a payment link. Paste the generated HTML into any site. Use fixed prices, quantities or a minimum and maximum amount. Configure capacity or expiry, pause, resume, archive or duplicate a link. A limited-capacity checkout reserves one use for 30 minutes while awaiting a transfer claim.
* **Backend integrations** — open **Operations → Websites**, create a sandbox website, then issue a site-specific key. Switch to a separate live website and key after testing. Multiple keys can coexist during rotation. A read key can retrieve orders. A write key can also create them. Choose an expiry or revoke individual keys. Hosted clients use the operator’s origin. Self-hosted clients use their own HTTPS origin.
* **WooCommerce checkout** — download the plugin ZIP from **Integration** and activate it in WordPress. Enable Tallyport in WooCommerce payment settings, enter the gateway HTTPS origin, live website key and signing secret, and set the website webhook endpoint to `https://your-store.example/wp-json/tallyport/v1/events`. The plugin supports classic and block checkout for INR orders. It checks the current gateway order before completing the store order. Reversals, recorded refunds and disputes flag the order for merchant review. Failed, expired and cancelled checkouts update pending store orders.
* **Sandbox** — API-created sandbox orders have isolated IDs and totals. The buyer page can simulate a pending claim, confirmation, rejection, or reversal. A site assigned a test processor uses that provider’s test checkout. Scope secrets to one website and environment.

Send a server-side POST to `/v1/orders`, with JSON and `Authorization: Bearer <site key>`:
~~~json
{"reference":"invoice-1042","title":"Workshop admission","amount":25000,"currency":"INR"}
~~~
Amounts are integer paise. Redirect the buyer to `checkout_url`. Repeating the request with identical details recovers the same checkout. A different amount or title for that reference returns 409. Store the order ID in your own database. Use `GET /v1/orders/{id}` for verification or `GET /v1/orders?page=1` for paginated history. `/openapi.json` contains the API definition. Legacy merchant keys and pre-upgrade payment links remain supported.

## Signed notifications and fulfilment
The operator sets `WEBHOOK_ORIGINS` to a comma-separated list of trusted public HTTPS destination origins. Create a website in the dashboard, enter its HTTPS endpoint, and save its one-time signing secret. Treat an allowlisted origin as trusted infrastructure: the operator is responsible for the destination and its DNS. Local/private network destinations are inappropriate for hosted merchant endpoints.

Tallyport records an event and its delivery job alongside a payment decision. The store receives the raw JSON body with `Tallyport-Event`, `Tallyport-Timestamp` (Unix seconds) and `Tallyport-Signature` (HMAC-SHA256 hex of `timestamp + "." + rawBody`). Check the timestamp, compare signatures in constant time, deduplicate using the event ID, and independently read the current order with the correct site key. Deliver your product once per order after checking the amount, currency, reference, environment and `paid` status. An older event may arrive after a newer one.

Delivery retries with backoff up to nine attempts. The website page shows attempts, HTTP codes, next retry and replay controls. **Service health** shows outstanding delivery jobs and API request IDs. A merchant redirect or buyer-provided reference alone is insufficient proof of payment.

## Merchant operations
* **Direct checkout** — an order-specific UPI QR is generated locally. UPI app links and bank instructions are available. The buyer can submit a bank reference, correct a rejected claim, report a problem, or open a support case with a private status link. The direct checkout offers English and Hindi payment instructions. Merchant branding, logo, policy and support details are under **Branding**.
* **Review** — check the beneficiary, reference and amount against the actual bank credit. Confirm or reject the claim. Review the order timeline, record fulfilment, track verified deposits, or reverse a mistaken confirmation with a reason. The receipt identifies the confirmation source. Deposits and manually recorded refunds are ledger entries; the merchant moves those funds separately.
* **Bank reconciliation** — paste a CSV for the currently configured receiving account, select column headers and preview the parsed credit rows. Dates use YYYY-MM-DD and amounts are INR. Matching compares the receiving details, amount and reference. Reimports are idempotent. Ambiguous claims remain unresolved. For example, `date,reference,credit,debit` followed by `2026-11-27,RRN000123,250.00,0` represents a ₹250 credit.
* **Invoices** — issue invoices with quantities, line items, discount, shipping and due dates. Optional recurring schedules generate new invoices. Invoice email and a due reminder require customer opt-in and configured email delivery. Claims under review stop reminders. Recurring invoices and automatic debit mandates have independent lifecycles.
* **Reporting** — filter by date, store, amount, order reference or status, save filter views, and download CSV. Daily close reports use UTC and show review activity, refunds and unmatched credits. Store and link reports distinguish starts and confirmations.
* **Team** — invite a registered, email-verified account as reviewer, reader, accountant or developer. Switch between workspaces. Reviewers can decide claims; accountants can export reports. Owners can set a high-value threshold requiring two distinct reviewers. Owners retain control over secrets and receiving details.
* **Account protection** — verified email recovery, password checks, authenticator codes, single-use recovery codes, passkey registration and passwordless sign-in, and session revocation. Passkeys require browser WebAuthn JSON support and an authenticator. The audit log records account, settings and payment activity.
* **Privacy and portability** — export links, orders, sites and refunds. A destination installation can import links as paused links with new IDs and archive historical orders without triggering fulfilment. Session credentials, bank details, provider keys and active webhooks must be configured separately. Closing an account disables checkout, sessions and keys. The operator manages accounting-record retention.
* **Custom domains** — verify a DNS TXT challenge, configure HTTPS on the operator’s reverse proxy, add the hostname to `CHECKOUT_DOMAINS`, and enable the hostname. Custom hostnames serve only the corresponding merchant’s buyer-facing pages. The operator origin remains available.

## Bank and payment partners
Open **Payment providers** and connect a merchant-owned account. Start with test credentials and a separate provider test webhook. Secrets are encrypted at rest. Assign each site to a single provider in its matching environment. Existing orders keep their original provider connection. Account activation, payment methods, product eligibility and pricing are provider-specific.

* **Razorpay** — connect hosted payment links and subscribe to `payment_link.paid`, `payment_link.expired`, `payment_link.cancelled`, refund lifecycle events and payment dispute events. In **Payment providers**, request full or multiple partial refunds. Use the same request reference and amount to retry a refund. Use `original` for a refund requested before this upgrade. Each monthly settlement page fetches up to 100 entries.
* **Razorpay partner products** — eligible accounts can request Smart Collect identifiers, create subscriptions using an existing plan, open a customer mandate authorisation link, cancel at cycle end, and request an idempotent Route transfer to an approved linked account. Subscribe to relevant subscription, virtual account and transfer events to record activity. Check provider status from the dashboard. If an identifier or subscription creation times out, reconcile the original request using its provider ID. Never reissue a money movement under a new reference to recover a timeout. Direct Route transfers move money from an eligible provider balance. They require explicit confirmation. Eligible Route accounts can allocate shares of captured payments to linked sellers. RazorpayX bank payouts require an approved fund account, the merchant’s enabled source account and permitted server IP. Both flows require an explicit request reference. Reconcile an ambiguous split in the provider dashboard before proceeding.
* **Stripe Checkout** — assign the account to a website. Subscribe to `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `refund.created`, `refund.updated`, `refund.failed` and `charge.dispute.*` events. Issue Stripe refunds in Stripe. Tallyport fetches the provider record when a notification arrives.
* **Direct transfers** — merchant review and statement matching work independently of either processor. The software does not supply merchant approval, bank network membership, or a settlement account.

**Refunds and disputes** lists provider updates and evidence deadlines for each order. The order API returns the booked refund total in paise and current dispute records. Existing installations begin tracking provider changes when the new webhook subscriptions are enabled. Historical provider disputes and external refunds need a provider event replay to appear.

## Deploy a shared or private installation
Choose a host with persistent disk, point a domain at it, and provide Docker Compose. Set `PAYMENT_DOMAIN` before starting:
~~~sh
PAYMENT_DOMAIN=pay.example.com docker compose up -d --build
~~~
The Compose configuration runs Caddy with automatic TLS, Tallyport, a persistent ledger volume and a separate backup volume. For a custom merchant hostname add its TLS site to Caddy as well. Use `PUBLIC_URL`, `HOST`, `PORT` and `DATA_DIR` for a direct Node installation. Expose Node only behind the HTTPS reverse proxy. Preserve the Host header. SQLite is supported in single-process deployment with local persistent storage.

| Variable | Purpose |
| --- | --- |
| WEBHOOK_ORIGINS | Operator-approved public HTTPS destinations for outgoing website webhooks |
| RESEND_API_KEY and MAIL_FROM | Optional Resend credentials and verified sender for verification, recovery, invoice and security emails |
| CHECKOUT_DOMAINS | Custom checkout hostnames with configured DNS and TLS |
| OPERATOR_EMAILS | Comma-separated email-verified owner accounts allowed into `/operator` |
| BACKUP_DIR | Enables daily verified snapshot backups. Compose sets this inside the backup volume. |
| LOG_RETENTION_DAYS | API request-log retention, default 30 days |

Keep provider secrets, databases, backups, environment files and credentials outside Git. Restrict OS access to the service account. The operator can decrypt data with the stored profile key. An off-host encrypted backup and tested recovery procedure are the operator’s responsibility.

## Upgrade, back up and restore
Before upgrading, take a snapshot with the maintenance tool. It uses SQLite’s online backup API, saves the encryption key, checks file digests and database integrity, and decrypts stored receiving records to verify the key.
~~~sh
node maintenance.mjs backup backups/pre-upgrade
node maintenance.mjs verify backups/pre-upgrade
node maintenance.mjs restore backups/pre-upgrade data-restored
~~~
Create the parent directory first. Restore takes a new destination and refuses to overwrite existing data. Restore into a separate directory, point `DATA_DIR` at it, and test login and order lookup before switching traffic. The app applies its schema additions on startup. For rollback, preserve new transactions separately and restore the pre-upgrade snapshot with its matching application revision. A blind rollback to an earlier snapshot can discard subsequent payments.

## Verification
`pnpm test` covers checkout, merchant isolation, statement reconciliation, invoices, refund records and backup/restore. Simulated Razorpay and Stripe events exercise partial refund retries, disputes arriving before capture, duplicate notifications, terminal checkout states and settlement pagination. Run `php woocommerce.test.php` to check store order transitions with simulated WooCommerce orders. A provider sandbox transaction and a checkout on your staging store exercise the actual account credentials, webhook delivery and WordPress configuration.
