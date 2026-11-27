# Tallyport
A self-hostable, multi-merchant checkout and payment ledger for direct INR transfers. Customers pay the merchant’s own receiving account. The app adds no per-transaction fee. Bank, network and hosting charges depend on your arrangements.

## Start locally
Install Node.js 24 or later. In this folder run:
~~~
node server.mjs
~~~
Open http://127.0.0.1:3000 and choose **Create a merchant account**. There are no npm dependencies. Use **Receiving details** for the payee name, merchant UPI ID and/or bank account number and IFSC. The bank details you enable will appear to buyers with a checkout link. Existing orders keep their original receiving instructions.

## Use a checkout on any website
1. In **Payment links**, create a product with its fixed price. Copy the generated HTML button into your website. Give customers the public HTTPS link when hosting.
2. Each checkout creates one order. Customers open their UPI app or use the bank instructions. Desktop customers can enter the UPI ID in their phone’s app.
3. Customers submit the reference supplied by their bank. Open **Payments → Needs review** and compare the beneficiary, amount and reference to an actual credit in your bank records. Confirm receipt or reject the claim. Confirmed totals are gross collections, before refunds or reversals. A rejected claim stays in the ledger.
4. Automatic bank verification requires an authorised acquiring bank or PSP status integration. The software does not establish one. Use a bank-enabled merchant UPI ID for commercial acceptance. See [UPI integration prerequisites](https://developers.google.com/pay/india/api/android/overview).

## Shared server or merchant-owned server
**Shared service** — an operator deploys one instance on a public HTTPS origin. Merchants register there and use the URLs and keys that instance issues. The operator controls the infrastructure, database and encryption key. No hosted service subscription is included with this source.

**Own server** — deploy a separate instance from the same source on your domain. Register there, add receiving details and generate links and keys there. Accounts, credentials and transactions belong to that instance. Existing links continue to use the instance that issued them.

On a server with Docker, run from this folder (replace the example domain):
~~~sh
docker build -t tallyport .
docker volume create tallyport-data
docker run -d --restart unless-stopped --name tallyport \
  -p 127.0.0.1:3000:3000 -v tallyport-data:/app/data \
  -e PUBLIC_URL=https://payments.example.com tallyport
~~~
Point your DNS at the host and configure HTTPS reverse proxying. For example, a Caddyfile on the host:
~~~
payments.example.com {
    reverse_proxy 127.0.0.1:3000
}
~~~
Keep the original Host header. Direct Node deployments can use PORT, HOST, PUBLIC_URL and DATA_DIR. Run a single instance with persistent local disk. Restrict data-directory access to the service account. For a consistent backup, stop the service and copy the entire data directory, including profile.key. Protect that backup. Restore the directory before restarting. The key encrypts receiving instructions at rest. Passwords use salted scrypt hashes. Server keys and session tokens are stored as hashes. An operator with access to the data directory can decrypt receiving details.

## Dynamic orders from your backend
Under **Integration**, generate a private API key. Keep it in your backend environment. Generating a replacement invalidates the previous key. Both endpoints require an Authorization header with the value “Bearer ” followed by the key.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| POST | /v1/orders | Create or recover an order by merchant reference |
| GET | /v1/orders/{id} | Read the current status for your own order |

Send JSON with reference, title, integer amount in paise, and currency set to INR. Example for ₹250:
~~~json
{"reference":"order-1042","title":"Workshop admission","amount":25000,"currency":"INR"}
~~~
The response contains id, reference, title, amount, currency, status and checkout_url. Send customers to checkout_url. Retrying the same reference and details returns the same order, while conflicting details return 409. Keep your reference stable for retries and unique across your websites. Calculate amounts on your backend from trusted product data.

Poll from your backend until the order is paid or rejected. States are open (awaiting transfer claim), review (claim received), paid (merchant confirmed receipt), and rejected. Before fulfilling, check the reference, amount and currency and record fulfilment once per order in your own database. The public checkout URL is private to its holder and lets the holder submit a reference.

## Verify
Run the automated merchant and checkout workflow tests with Node.js 24:
~~~
node --test gateway.test.mjs
~~~
