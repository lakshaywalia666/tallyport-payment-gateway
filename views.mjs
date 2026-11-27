export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = n => new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(n/100);
const labels = {open:'Awaiting transfer',review:'Needs review',paid:'Confirmed',rejected:'Rejected'};
const badge = s => `<span class="tag ${s}">${labels[s]}</span>`;
const brand = `<span class="brand"><i aria-hidden="true">≋</i> Tallyport</span>`;
const shell = (title,body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Tallyport</title><link rel="stylesheet" href="/style.css"><script defer src="/ui.js"></script></head><body>${body}</body></html>`;
const field = (name,label,type='text',extra='') => `<label>${label}<input type="${type}" name="${name}" ${extra} required></label>`;
const form = (path,body) => `<form method="post" action="${path}">${body}</form>`;
const button = label => `<button>${label}</button>`;
const nav = [['/','Overview'],['/payments','Payments'],['/links','Payment links'],['/integrate','Integration'],['/settings','Receiving details']];
export function workspace(m,path,title,body) {
  return shell(title,`<aside>${brand}<nav>${nav.map(([href,label],i)=>`<a class="${href===path?'active':''}" href="${href}"><span aria-hidden="true">${['▦','≡','∞','⌘','⚙'][i]}</span>${label}</a>`).join('')}</nav><footer><strong>${esc(m.name)}</strong><small>Merchant account</small>${form('/logout',button('Sign out'))}</footer></aside><main><div class="crumb">Workspace <b>/</b> ${esc(title)}</div>${body}</main>`);
}
export function auth(signup=false) {
  return shell(signup?'Create account':'Sign in',`<div class="auth"><section class="poster">${brand}<div><small>MERCHANT WORKSPACE</small><h1>Payments,<br>in your hands.</h1><p>Accept direct transfers and track every order from one ledger.</p></div><div aria-hidden="true" class="waves"></div></section><section class="authform"><h2>${signup?'Create your account':'Merchant sign in'}</h2>${form(signup?'/signup':'/login',(signup?field('name','Business name','text','maxlength="80" autocomplete="organization"'):'')+field('email','Email address','email','autocomplete="username" maxlength="254"')+field('password','Password','password',signup?'minlength="12" maxlength="256" autocomplete="new-password" placeholder="At least 12 characters"':'autocomplete="current-password"')+button(signup?'Create account':'Sign in'))}<p><a href="${signup?'/login':'/signup'}">${signup?'Already registered? Sign in':'Create a merchant account'}</a></p></section></div>`);
}
export function profile(m,p) {
  const input=(k,l,extra='')=>`<label>${l}<input name="${k}" value="${esc(p[k])}" ${extra}></label>`;
  return workspace(m,'/settings','Receiving details',`<h1>Receiving details</h1><p>Enter a merchant UPI ID, bank transfer details, or both. Customers see these instructions at checkout.</p><div class="panel narrow">${form('/settings',input('name','Payee or account holder name','required maxlength="80"')+input('upi','Merchant UPI ID','placeholder="business@bank"')+input('mc','UPI merchant category code (if assigned)','pattern="[0-9]{4}"')+input('account','Bank account number','inputmode="numeric"')+input('ifsc','IFSC','maxlength="11"')+field('password','Confirm your password','password','autocomplete="current-password"')+button('Save receiving details'))}</div>`);
}
function table(rows) {
  if(!rows.length) return '<div class="empty"><strong>No payments here yet</strong><p>Orders appear here when a checkout starts.</p></div>';
  return `<div class="scroll"><table><thead><tr><th>Order</th><th>Created</th><th>Status</th><th>Amount</th></tr></thead><tbody>${rows.map(r=>`<tr><td><a href="/payment/${r.id}">${esc(r.title)}</a><small>${esc(r.ref)}</small></td><td>${new Date(r.created).toISOString().slice(0,10)}</td><td>${badge(r.status)}</td><td>${money(r.amount)}</td></tr>`).join('')}</tbody></table></div>`;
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
  return workspace(m,'/links','Payment links',`<h1>Payment links</h1><p>Use one button across your websites. Each checkout gets its own order.</p>${m.profile?`<section class="panel narrow"><h2>Create a link</h2>${form('/links',field('title','Product or service','text','maxlength="100"')+field('amount','Price in rupees','number','step=".01" min=".01" max="10000000"')+button('Create link'))}</section>`:'<a class="btn" href="/settings">Add receiving details</a>'}${rows.map(r=>`<section class="panel"><header><h2>${esc(r.title)}</h2><b>${money(r.amount)}</b></header><p><a href="/buy/${r.id}">Open checkout</a></p>${snippet('<a href="'+origin+'/buy/'+r.id+'">Pay now</a>')}</section>`).join('')}`);
}
export function integrate(m,origin,key) {
  return workspace(m,'/integrate','Integration',`<h1>Website integration</h1><section class="panel"><h2>Embed a payment button</h2><p>Create a fixed-price payment link and copy its HTML into any website.</p><a href="/links">Manage payment links</a></section><section class="panel"><h2>Connect your backend</h2><p>Use your platform operator’s server, or deploy this app on your own HTTPS domain. Create the merchant account and key on the instance you choose.</p><details><summary>Run on my own server</summary><p>Extract the source bundle and follow the Docker and HTTPS setup in README.md. Sign up on your new instance to generate its integration code.</p><a href="/self-host.tar.gz" download>Download server source</a></details><p>Current server</p>${snippet(origin)}${key?`<p>Save this secret in your server environment now. It appears once.</p>${snippet(key)}`:''}${form('/key',field('password','Confirm password to issue a server key','password','autocomplete="current-password"')+button(m.api_hash?'Replace existing API key':'Generate API key'))}<p>Run on your website’s backend. Set the price from your order database and use a unique order reference.</p>${snippet(`const response = await fetch("${origin}/v1/orders", {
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
  return publicPage(r.title,`<p>${esc(m.name)}</p><h2>${money(r.amount)}</h2>${form('/buy/'+r.id,button('Start checkout'))}`);
}
export function checkout(r,p) {
  const upi=new URLSearchParams({pa:p.upi,pn:p.name,tr:r.id,tn:r.ref,am:(r.amount/100).toFixed(2),cu:'INR'});
  if(p.mc) upi.set('mc',p.mc);
  const details=`<p>Pay to <strong>${esc(p.name)}</strong></p><h2>${money(r.amount)}</h2><small>Order ${esc(r.ref)}</small><p>${badge(r.status)}</p>`;
  const instructions=(p.upi?`<h3>Pay by UPI</h3><a class="btn" href="upi://pay?${esc(upi)}">Open UPI app</a><p>UPI ID <code>${esc(p.upi)}</code></p>`:'')+(p.account?`<h3>Bank transfer</h3><p>Account <code>${esc(p.account)}</code><br>IFSC <code>${esc(p.ifsc)}</code></p>`:'');
  const content=r.status==='open'?instructions+form('/pay/'+r.id,field('utr','After paying, enter the bank transaction reference','text','minlength="6" maxlength="35"')+button('Submit for review')):`<p>${{review:'The merchant will check your transfer against their bank record. Refresh this page to see the result.',paid:'The merchant confirmed receipt of this payment.',rejected:'The merchant could not match the transfer. Contact the merchant with your bank reference before paying again.'}[r.status]}</p>`;
  return publicPage(r.title, details+content);
}
export function detail(m,r,p) {
  return workspace(m,'/payments','Order details',`<h1>${esc(r.title)}</h1><section class="panel narrow">${badge(r.status)}<h2>${money(r.amount)}</h2><p>Order reference <strong>${esc(r.ref)}</strong></p><p>Payee <strong>${esc(p.name)}</strong></p><p>Bank reference <strong>${esc(r.utr||'Awaiting customer')}</strong></p>${r.reviewed?`<p>Reviewed ${new Date(r.reviewed).toISOString()}</p>`:''}${r.status==='review'?form('/payment/'+r.id,`<label class="check"><input type="checkbox" required> I checked the reference, payee and amount against my bank statement.</label><div class="actions"><button name="decision" value="paid">Confirm receipt</button><button class="secondary" name="decision" value="rejected">Reject claim</button></div>`):''}<p><a href="/pay/${r.id}">Open customer checkout</a></p></section>`);
}
