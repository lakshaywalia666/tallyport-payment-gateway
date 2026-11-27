document.addEventListener('submit',async e=>{
  const form=e.target;if(!form.matches('.passkey'))return;
  e.preventDefault();const output=form.querySelector('output'),mode=form.dataset.mode;
  const send=async(step,data)=>{
    const res=await fetch('/passkeys/'+mode+'/'+step,{method:'POST',body:data});
    if(!res.ok)throw Error('Request failed ('+res.status+'). Check your credentials and retry.');
    return res.json();
  };
  try{
    if(!window.PublicKeyCredential||!PublicKeyCredential.parseCreationOptionsFromJSON||!PublicKeyCredential.parseRequestOptionsFromJSON)throw Error('Use a browser with passkey JSON support.');
    const data=new URLSearchParams(new FormData(form));
    const options=await send('start',data);
    const credential=mode==='register'?await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(options)}):await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(options)});
    await send('finish',new URLSearchParams({credential:JSON.stringify(credential.toJSON()),label:data.get('label')||''}));
    if(mode==='login')location.assign('/');else{form.reset();output.textContent='Passkey registered.';}
  }catch(error){output.textContent=error.message;}
});
document.addEventListener('click', async event => {
  if (event.target.matches('.print')) { window.print(); return; }
  if (!event.target.matches('.copy')) return;
  const button = event.target;
  const pre = button.previousElementSibling;
  try {
    await navigator.clipboard.writeText(pre.textContent);
    button.textContent = 'Copied';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(pre);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    button.textContent = 'Selected';
  }
});
