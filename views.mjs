export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = n => new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(n/100);
const labels = {open:'Awaiting transfer',review:'Needs review',paid:'Confirmed',rejected:'Rejected',reversed:'Reversed',expired:'Expired',failed:'Failed',cancelled:'Cancelled'};
const badge = s => `<span class="tag ${s}">${labels[s]}</span>`;
const brand = `<span class="brand"><i aria-hidden="true">≋</i> Tallyport</span>`;
const shell = (title,body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Tallyport</title><link rel="stylesheet" href="/style.css"><script defer src="/ui.js"></script></head><body>${body}</body></html>`;
const field = (name,label,type='text',extra='') => `<label>${label}<input type="${type}" name="${name}" ${extra} required></label>`;
const form = (path,body) => `<form method="post" action="${path}">${body}</form>`;
const button = label => `<button>${label}</button>`;
const nav = [['/','Overview'],['/payments','Payments'],['/links','Payment links'],['/integrate','Integration'],['/settings','Receiving details'],['/stores','Operations']];
export function workspace(m,path,title,body) {
  return shell(title,`<aside>${brand}<nav>${nav.map(([href,label],i)=>`<a class="${href===path?'active':''}" href="${href}"><span aria-hidden="true">${['▦','≡','∞','⌘','⚙','▤'][i]}</span>${label}</a>`).join('')}</nav><footer><strong>${esc(m.name)}</strong><small>${esc(m.role||'Merchant account')}</small><a class="switch" href="/workspace">Switch workspace</a>${form('/logout',button('Sign out'))}</footer></aside><main><div class="crumb">Workspace <b>/</b> ${esc(title)}</div>${body}</main>`);
}
export function auth(signup=false) {
  return shell(signup?'Create account':'Sign in',`<div class="auth"><section class="poster">${brand}<div><small>MERCHANT WORKSPACE</small><h1>Payments,<br>in your hands.</h1><p>Accept direct transfers and track every order from one ledger.</p></div><div aria-hidden="true" class="waves"></div></section><section class="authform"><h2>${signup?'Create your account':'Merchant sign in'}</h2>${form(signup?'/signup':'/login',(signup?field('name','Business name','text','maxlength="80" autocomplete="organization"'):'')+field('email','Email address','email','autocomplete="username" maxlength="254"')+field('password','Password','password',signup?'minlength="12" maxlength="256" autocomplete="new-password" placeholder="At least 12 characters"':'autocomplete="current-password"')+(signup?'':'<label>Authenticator or recovery code (if enabled)<input name="code" autocomplete="one-time-code"></label>')+button(signup?'Create account':'Sign in'))}<p><a href="${signup?'/login':'/signup'}">${signup?'Already registered? Sign in':'Create a merchant account'}</a></p>${signup?'':'<form class="passkey" data-mode="login"><button>Sign in with a passkey</button><output aria-live="polite"></output></form>'}<p><a href="/recover">Recover account</a></p></section></div>`);
}
export function profile(m,p) {
  const input=(k,l,extra='')=>`<label>${l}<input name="${k}" value="${esc(p[k])}" ${extra}></label>`;
  return workspace(m,'/settings','Receiving details',`<h1>Receiving details</h1><p>Enter a merchant UPI ID, bank transfer details, or both. Customers see these instructions at checkout.</p><div class="panel narrow">${form('/settings',input('name','Payee or account holder name','required maxlength="80"')+input('upi','Merchant UPI ID','placeholder="business@bank"')+input('mc','UPI merchant category code (if assigned)','pattern="[0-9]{4}"')+input('account','Bank account number','inputmode="numeric"')+input('ifsc','IFSC','maxlength="11"')+field('password','Confirm your password','password','autocomplete="current-password"')+(m.totp?input('code','Authenticator code','required'):'')+button('Save receiving details'))}</div>`);
}
function table(rows) {
  if(!rows.length) return '<div class="empty"><strong>No payments here yet</strong><p>Orders appear here when a checkout starts.</p></div>';
  return `<div class="scroll"><table><thead><tr><th>Order</th><th>Created</th><th>Status</th><th>Amount</th></tr></thead><tbody>${rows.map(r=>`<tr><td><a href="/payment/${r.id}">${esc(r.title)}</a><small>${esc(r.client_ref||r.ref)}</small></td><td>${new Date(r.created).toISOString().slice(0,10)}</td><td>${badge(r.status)}</td><td>${money(r.amount)}</td></tr>`).join('')}</tbody></table></div>`;
}
export function overview(m,s,rows) {
  return workspace(m,'/','Overview',`<div class="heading"><div><h1>Payment overview</h1><p>Your collections across all websites.</p></div><a class="btn" href="${m.profile?'/links':'/settings'}">${m.profile?'Create payment link':'Set up receiving details'}</a></div><div class="cards"><article class="hero"><small>Total confirmed</small><strong>${money(s.total||0)}</strong><span>${s.paid||0} confirmed payments</span></article><article><small>Needs review</small><strong>${s.review||0}</strong><a href="/payments?status=review">Review transfers</a></article><article><small>Total orders</small><strong>${s.orders}</strong><a href="/payments">View ledger</a></article></div><section class="panel"><header><h2>Recent payments</h2><a href="/payments">View all</a></header>${table(rows)}</section>`);
}
export function ledger(m,status,rows,page,more) {
  const url=(s,n)=>'/payments?status='+s+'&amp;page='+n;
  return workspace(m,'/payments','Payments',`<h1>Payment ledger</h1><div class="tabs">${['',...Object.keys(labels)].map(s=>`<a class="${s===status?'chosen':''}" href="${url(s,1)}">${labels[s]||'All payments'}</a>`).join('')}</div><section class="panel">${table(rows)}</section><p>${page>1?`<a href="${url(status,page-1)}">Previous</a>　`:''}${more?`<a href="${url(status,page+1)}">Next page</a>`:''}</p>`);
}
const snippet = code => `<div class="snippet"><pre>${esc(code)}</pre><button class="copy" type="button">Copy</button></div>`;
export function links(m,rows,origin) {
  return workspace(m,'/links','Payment links',`<h1>Payment links</h1><p>Use one button across your websites. Each checkout gets its own order.</p>${m.profile?`<section class="panel narrow"><h2>Create a link</h2>${form('/links',field('title','Product or service','text','maxlength="100"')+field('amount','Price in rupees','number','step=".01" min=".01" max="10000000"')+'<label>Maximum price for a customer-entered amount (optional)<input name="maximum" type="number" step=".01"></label><label>Checkout capacity (optional)<input type="number" name="capacity" min="1"></label><label>Expires at end of day UTC (optional)<input type="date" name="expires"></label>'+button('Create link'))}</section>`:'<a class="btn" href="/settings">Add receiving details</a>'}${rows.map(r=>`<section class="panel"><header><h2>${esc(r.title)}</h2><b>${money(r.amount)}</b></header><p><a href="/buy/${r.id}">Open checkout</a> · ${esc(r.state)}</p>${form('/link-controls','<input type="hidden" name="id" value="'+r.id+'"><label>Manage link<select name="action"><option value="paused">Pause</option><option value="active">Activate</option><option value="archived">Archive</option><option value="duplicate">Duplicate</option></select></label>'+button('Apply'))}${snippet('<a href="'+origin+'/buy/'+r.id+'">Pay now</a>')}</section>`).join('')}`);
}
export function integrate(m,origin,key) {
  return workspace(m,'/integrate','Integration',`<h1>Website integration</h1><p><a href="/setup">Integration setup checklist</a></p><p><a href="/stores">Website keys, sandbox and webhooks</a> · <a href="/openapi.json">API specification</a> · <a href="/woocommerce.zip">WooCommerce plugin</a></p><section class="panel"><h2>Embed a payment button</h2><p>Create a fixed-price payment link and copy its HTML into any website.</p><a href="/links">Manage payment links</a></section><section class="panel"><h2>Connect your backend</h2><p>Use your platform operator’s server, or deploy this app on your own HTTPS domain. Create the merchant account and key on the instance you choose.</p><details><summary>Run on my own server</summary><p>Extract the source bundle and follow the Docker and HTTPS setup in README.md. Sign up on your new instance to generate its integration code.</p><a href="/self-host.tar.gz" download>Download server source</a></details><p>Current server</p>${snippet(origin)}${key?`<p>Save this secret in your server environment now. It appears once.</p>${snippet(key)}`:''}${form('/key',field('password','Confirm password to issue a server key','password','autocomplete="current-password"')+(m.totp?field('code','Authenticator code'):'')+button(m.api_hash?'Replace existing API key':'Generate API key'))}<p>Run on your website’s backend. Set the price from your order database and use a unique order reference.</p>${snippet(`const response = await fetch("${origin}/v1/orders", {
  method: "POST",
  headers: {
    Authorization: "Bearer " + process.env.TALLYPORT_KEY,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ reference: "invoice-1042", title: "Workshop",
    amount: 25000, currency: "INR" })
});
if (!response.ok) throw Error("Checkout creation failed");
const order = await response.json();
// Redirect the customer to order.checkout_url.`)}<p>Poll <code>GET /v1/orders/{id}</code> with the same key. Fulfil only after the status is <code>paid</code> and the amount, currency and reference match your order.</p></section>`);
}
export function publicPage(title,body) {return shell(title,`<div class="checkout">${brand}<section class="panel"><h1>${esc(title)}</h1>${body}</section></div>`);}
export function product(r,m) {
  return publicPage(r.title,`<p>${esc(m.name)}</p><h2>${money(r.amount)}</h2>${form('/buy/'+r.id,(r.max_amount?field('amount','Choose an amount in INR','number',`min="${r.amount/100}" max="${r.max_amount/100}" step="0.01"`):r.capacity?'':field('quantity','Quantity','number','min="1" max="1000" value="1"'))+button('Start checkout'))}`);
}
export function upiUrl(r,p){
  const upi=new URLSearchParams({pa:p.upi,pn:p.name,tr:r.id,tn:r.client_ref||r.ref,am:(r.amount/100).toFixed(2),cu:'INR'});
  if(p.mc)upi.set('mc',p.mc);
  return 'upi://pay?'+upi;
}
export function receipt(r,p){
  return publicPage(r.sandbox?'Sandbox receipt':'Payment receipt',`<p>Receipt ${esc(r.id)}</p><h2>${money(r.amount)}</h2><p>Payee: ${esc(p.name)}</p><p>Order: ${esc(r.client_ref||r.ref)}</p><p>${badge(r.status)} · ${esc(r.source||'merchant')}</p><p>${new Date(r.reviewed).toISOString()}</p><button type="button" class="print">Print receipt</button>`);
}
export function checkout(r,p,brand={},lang='en') {
  if(r.sandbox)return publicPage('Sandbox checkout',`<h2>${money(r.amount)}</h2><p>Simulation · ${esc(r.ref)} · ${badge(r.status)}</p>${form('/pay/'+r.id,'<label>Scenario<select name="simulate"><option value="review">Pending claim</option><option value="paid">Confirm payment</option><option value="rejected">Reject claim</option><option value="reversed">Reverse confirmed payment</option></select></label>'+button('Run simulation'))}`);
  const details=`<p>Pay to <strong>${esc(p.name)}</strong></p><h2>${money(r.amount)}</h2><small>Order ${esc(r.ref)}</small><p>${badge(r.status)}</p>`;
  const instructions=(p.upi?`<h3>Pay by UPI</h3><img class="qr" alt="Scan to pay this order via UPI" src="/qr/${r.id}"><a class="btn" href="${esc(upiUrl(r,p))}">Open UPI app</a><p>UPI ID <code>${esc(p.upi)}</code></p>`:'')+(p.account?`<h3>Bank transfer</h3><p>Account <code>${esc(p.account)}</code><br>IFSC <code>${esc(p.ifsc)}</code></p>`:'');
  const content=r.status==='open'?instructions+form('/pay/'+r.id,field('utr','After paying, enter the bank transaction reference','text','minlength="6" maxlength="35"')+button('Submit for review')):`<p>${{review:'The merchant will check your transfer against their bank record. Refresh this page to see the result.',paid:'The merchant confirmed receipt of this payment.',reversed:'The merchant reversed the confirmation. Contact support.',expired:'This checkout expired. Contact the merchant if you already transferred funds.',rejected:'The merchant could not match the transfer. Contact the merchant with your bank reference before paying again.'}[r.status]}</p>`;
  const translate=s=>{
    if(lang!=='hi')return s;
    return s.replaceAll('Open UPI app','UPI ऐप खोलें').replaceAll('Pay by UPI','UPI से भुगतान करें').replaceAll('Bank transfer','बैंक ट्रांसफ़र').replaceAll('Submit for review','सत्यापन के लिए भेजें').replaceAll('After paying, enter the bank transaction reference','भुगतान के बाद बैंक संदर्भ संख्या दर्ज करें').replaceAll('Pay to <strong>','प्राप्तकर्ता <strong>').replaceAll('Awaiting transfer','भुगतान की प्रतीक्षा').replaceAll('Needs review','सत्यापन लंबित').replaceAll('The merchant will check your transfer against their bank record. Refresh this page to see the result.','व्यापारी बैंक रिकॉर्ड से भुगतान की पुष्टि करेगा। स्थिति देखने के लिए पेज दोबारा खोलें।');
  };
  const urls=JSON.parse(r.return_options||'{}');r.return_url=urls[r.status]||(['expired','rejected','reversed','open'].includes(r.status)?urls.cancel:null)||r.return_url;
  const correction=['expired','rejected'].includes(r.status)?form('/pay/'+r.id,field('utr','Already transferred? Enter the correct bank reference')+button('Request review')):'';
  return publicPage(r.title, '<p><a lang="en" href="?lang=en">English</a> · <a lang="hi" href="?lang=hi">हिन्दी</a></p>'+(brand.logo?'<img class="merchant-logo" alt="'+esc(brand.name)+'" src="'+esc(brand.logo)+'">':'')+(brand.name?'<p>'+esc(brand.name)+'</p>':'')+translate(details+content)+correction+(r.status==='paid'?'<p><a href="/receipt/'+r.id+'">View receipt</a></p>':'')+(r.return_url?'<p><a href="'+esc(r.return_url)+'">Return to store</a></p>':'')+(brand.contact?'<p>Support: '+esc(brand.contact)+'</p>':'')+(brand.policy?'<details><summary>Refund policy</summary>'+esc(brand.policy)+'</details>':''));
}
export function detail(m,r,p) {
  return workspace(m,'/payments','Order details',`<h1>${esc(r.title)}</h1><section class="panel narrow">${badge(r.status)}<h2>${money(r.amount)}</h2><p>Order reference <strong>${esc(r.ref)}</strong></p><p>Payee <strong>${esc(p.name)}</strong></p><p>Bank reference <strong>${esc(r.utr||'Awaiting customer')}</strong></p>${r.reviewed?`<p>Reviewed ${new Date(r.reviewed).toISOString()}</p>`:''}${r.status==='review'?form('/payment/'+r.id,`<label class="check"><input type="checkbox" required> I checked the reference, payee and amount against my bank statement.</label><div class="actions"><button name="decision" value="paid">Confirm receipt</button><button class="secondary" name="decision" value="rejected">Reject claim</button></div>`):''}<p><a href="/pay/${r.id}">Open customer checkout</a></p></section>`);
}
