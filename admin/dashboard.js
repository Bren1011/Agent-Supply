'use strict';
const $=id=>document.getElementById(id);
const internal='0x306494a9854d4b803427f1b02d79c57d21fb5617';
function node(tag,value){const e=document.createElement(tag);e.textContent=String(value??'—');return e;}
function classify(t){if(t.network==='eip155:84532')return 'Testnet';if(t.network!=='eip155:8453')return 'Unknown network';if(!/^0x[0-9a-f]{40}$/i.test(t.payer||''))return 'Unknown payer';return t.payer.toLowerCase()===internal?'Internal test':'External (unverified)';}
function tile(label,value){const e=node('div','');e.className='tile';e.append(node('small',label),node('strong',value));return e;}
async function get(path){const r=await fetch(path,{cache:'no-store',credentials:'same-origin'});if(!r.ok)throw Error(path+' returned '+r.status);return r.json();}
let busy=false;
async function refresh(){if(busy)return;busy=true;$('refresh').disabled=true;try{
const [m,l,c,h]=await Promise.all(['/admin/data/metrics','/admin/data/transactions','/api/catalog','/health'].map(get));
const tx=l.transactions;const ext=tx.filter(t=>classify(t)==='External (unverified)');const amount=ext.reduce((s,t)=>s+Math.round(Number(t.amount)*100),0)/100;
$('metrics').replaceChildren(tile('Mainnet volume','$'+l.liveUSDC),tile('External payment volume (unverified)','$'+amount.toFixed(2)),tile('Internal mainnet tests',tx.filter(t=>classify(t)==='Internal test').length),tile('Testnet transactions',l.testTransactions),tile('API requests',m.requests),tile('Payment challenges',m.paymentChallenges),tile('Capability requests',m.capabilityRequests.length),tile('Settlement headers',m.settlementHeaderResponses));
$('warning').textContent=m.settlementHeaderResponses!==l.totalTransactions?'Reconciliation required: '+m.settlementHeaderResponses+' settlement-header responses vs '+l.totalTransactions+' unique recorded transactions. Counts may differ for several reasons.':'Counts match; independent onchain reconciliation still pending.';
$('transactions').replaceChildren(...tx.map(t=>{const tr=node('tr','');for(const v of [new Date(t.time).toLocaleString(),classify(t),t.service,t.amount,t.payer])tr.append(node('td',v));const td=node('td','');if(/^0x[0-9a-f]{64}$/i.test(t.transaction||'')&&['eip155:8453','eip155:84532'].includes(t.network)){const a=node('a','View receipt');a.href='https://'+(t.network==='eip155:84532'?'sepolia.':'')+'basescan.org/tx/'+t.transaction;a.target='_blank';a.rel='noopener noreferrer';td.append(a);}else td.textContent='Unavailable';tr.append(td);return tr;}));
$('products').replaceChildren(...c.services.map(s=>tile(s.name+' · '+s.status,'$'+s.price)));
$('requests').replaceChildren(...(m.capabilityRequests.length?m.capabilityRequests.map(e=>node('p',e.time+' — '+e.task)):[node('p','No capability requests yet.')]));
$('system').replaceChildren(node('p','Server: '+h.status+' | Network: '+h.network+' | Mode: '+h.paymentMode),node('p','Payment configuration: '+(h.paymentEnabled?'enabled':'disabled')+' (not a settlement readiness check)'));
$('status').textContent='Updated '+new Date().toLocaleTimeString();
}catch(e){$('status').textContent='Refresh failed: '+e.message+' — displayed data may be stale.';}finally{busy=false;$('refresh').disabled=false;}}
$('refresh').addEventListener('click',refresh);refresh();setInterval(()=>{if(!document.hidden)refresh();},60000);
