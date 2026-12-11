// Functional checks against a running test server started with OTP_CHANNEL=off TRUST_PROXY=1.
// BASE=http://localhost:3100 ADMIN_PASSWORD=test123 node tests/functional.js
const B = process.env.BASE || 'http://localhost:3100', PW = process.env.ADMIN_PASSWORD;
const assert = require('assert');
const sleep = ms => new Promise(r => setTimeout(r, ms));
class C { constructor(ip){this.ck='';this.ip=ip||'10.9.9.'+Math.floor(Math.random()*250)}
  async r(p,o={}){const h={Cookie:this.ck,'X-Forwarded-For':this.ip};let b;if(o.form)b=o.form;else if(o.body!==undefined){h['Content-Type']='application/json';b=JSON.stringify(o.body)}
   const res=await fetch(B+p,{method:b?'POST':'GET',headers:h,body:b});for(const c of res.headers.getSetCookie()){const kv=c.split(';')[0];const n=kv.split('=')[0];this.ck=this.ck.split('; ').filter(x=>x&&!x.startsWith(n+'=')).concat(kv).join('; ')}
   const ct=res.headers.get('content-type')||'';return ct.includes('json')?{...(await res.json()),status:res.status}:{status:res.status,text:await res.text()}}}
const ist = ms => new Date(ms + 5.5*3600e3).toISOString().slice(0,19);
let pass=0; const ok=(c,m)=>{assert(c,m);pass++;console.log('  ✓',m)};
(async()=>{
  const A=new C('10.0.0.1'); await A.r('/api/admin/login',{body:{password:PW}});
  await A.r('/api/admin/reset',{body:{confirm:'RESET',what:'everything'}});
  const csv=`slot,variant,section,difficulty,time_limit,stem,option_a,option_b,option_c,option_d,answer,explanation\n1,a,A,easy,6,Q1a,A1,B1,C1,D1,A,e\n2,a,A,hard,6,Q2a,A2,B2,C2,D2,B,e\n3,a,B,easy,6,Q3a,A3,B3,C3,D3,C,e\n`;
  const fd=new FormData(); fd.append('file',new Blob([csv]),'b.csv'); ok((await A.r('/api/admin/items/import',{form:fd})).imported===3,'mini bank imported');
  await A.r('/api/admin/settings',{body:{start_at_ist:ist(Date.now()+60000),require_approval:'1',registration_open:'1',negative_mark:'0.25',grace_seconds:'1',late_join_minutes:'10',close_minutes:'35',results_status:'hidden'}});
  const png=new Blob([Buffer.from('89504e470d0a1a0a','hex')],{type:'image/png'});
  async function reg(c,k,extra={}){const f=new FormData();Object.entries({name:'Student '+k,email:`s${k}@x.test`,mobile:'98765432'+String(k).padStart(2,'0'),nmo_id:'NMO'+k,college:'College '+k,category:'MBBS Phase II',password:'password1',consent_data:'1',...extra}).forEach(([a,b])=>f.append(a,b));f.append('id_doc',png,'id.png');return c.r('/api/register',{form:f})}
  const s=[1,2,3,4,5].map(k=>new C('10.1.1.'+k));
  for(let i=0;i<5;i++) ok((await reg(s[i],i+1)).ok, 'register student '+(i+1));
  const dup=await reg(new C(),9,{nmo_id:'NMO1'}); ok(dup.status===409,'duplicate NMO ID rejected: '+dup.error);
  const dup2=await reg(new C(),10,{mobile:'9876543201'}); ok(dup2.status===409,'duplicate mobile rejected');
  for(const c of s) await c.r('/api/login',{body:{id:'98765432'+String(s.indexOf(c)+1).padStart(2,'0'),password:'password1'}});
  const pend=await s[0].r('/api/quiz/start',{body:{pledge:true}}); ok(pend.status===403 && /awaiting/.test(pend.error),'unapproved student blocked');
  const list=await A.r('/api/admin/students'); await A.r('/api/admin/students/status',{body:{ids:list.rows.map(x=>x.id),status:'approved'}});
  const early=await s[0].r('/api/quiz/start',{body:{pledge:true}}); ok(early.status===403 && /not started/.test(early.error),'start before start time blocked');
  const img=await s[0].r('/api/quiz/image?q=0'); ok(img.status===404,'no image or question before start');
  await A.r('/api/admin/settings',{body:{start_at_ist:ist(Date.now()-1000)}});
  const nop=await s[0].r('/api/quiz/start',{body:{}}); ok(nop.status===400,'pledge required');
  // student 1: answers all correctly, quickly
  let q=await s[0].r('/api/quiz/start',{body:{pledge:true}}); ok(q.ok && q.qIndex===0 && q.options.length===4 && !('answer' in q),'first question served without the key');
  const key={Q1a:'A1',Q2a:'B2',Q3a:'C3'};
  while(!q.done){ q=await s[0].r('/api/quiz/answer',{body:{qIndex:q.qIndex,choice:q.options.indexOf(key[q.stem])}}) }
  ok(q.done && q.answered===3,'student 1 finished, 3 answered');
  const again=await s[0].r('/api/quiz/start',{body:{pledge:true}}); ok(again.done,'second attempt not possible (returns done)');
  // student 2: one right, one wrong, one skip
  q=await s[1].r('/api/quiz/start',{body:{pledge:true}});
  const stale=await s[1].r('/api/quiz/answer',{body:{qIndex:2,choice:0}}); ok(stale.accepted===false && stale.qIndex===0,'answer for a future question ignored');
  q=await s[1].r('/api/quiz/answer',{body:{qIndex:0,choice:q.options.indexOf('A1')}});
  q=await s[1].r('/api/quiz/answer',{body:{qIndex:1,choice:q.options.indexOf('A2')}});
  q=await s[1].r('/api/quiz/answer',{body:{qIndex:2,choice:null}}); ok(q.done,'student 2 finished');
  // student 3: let Q1 time out (6s + 1s grace), then late answer is refused
  q=await s[2].r('/api/quiz/start',{body:{pledge:true}}); ok(q.remainingMs<=6000 && q.remainingMs>5000,'server timer ≈ 6 s');
  await sleep(7600);
  const late=await s[2].r('/api/quiz/answer',{body:{qIndex:0,choice:0}}); ok(late.accepted===false && late.qIndex===1,'late answer refused; moved to Q2');
  // second device for student 3 mid-quiz
  const dev2=new C('10.7.7.7'); await dev2.r('/api/login',{body:{id:'9876543203',password:'password1'}});
  const old=await s[2].r('/api/quiz/current'); ok(old.status===401 && old.reason==='session_replaced','old device logged out after second-device login');
  q=await dev2.r('/api/quiz/current'); ok(q.qIndex===1,'second device resumes at the current question');
  await dev2.r('/api/quiz/event',{body:{type:'hidden'}}); await dev2.r('/api/quiz/event',{body:{type:'blur'}}); await dev2.r('/api/quiz/event',{body:{type:'fs_exit'}}); await dev2.r('/api/quiz/event',{body:{type:'copy'}});
  const badEv=await dev2.r('/api/quiz/event',{body:{type:'nonsense'}}); ok(badEv.status===400,'unknown event type rejected');
  q=await dev2.r('/api/quiz/answer',{body:{qIndex:1,choice:q.options.indexOf('B2')}});
  q=await dev2.r('/api/quiz/answer',{body:{qIndex:2,choice:q.options.indexOf('C3')}}); ok(q.done,'student 3 finished');
  // student 4 shares an IP with student 5 and copies their answers exactly like student 1 (tie on score)
  s[4].ip=s[3].ip; await s[4].r('/api/login',{body:{id:'9876543205',password:'password1'}});
  const wrongKey={Q1a:'D1',Q2a:'D2',Q3a:'D3'};
  for(const c of [s[3],s[4]]){ q=await c.r('/api/quiz/start',{body:{pledge:true}}); while(!q.done) q=await c.r('/api/quiz/answer',{body:{qIndex:q.qIndex,choice:q.options.indexOf(wrongKey[q.stem])}}) }
  await A.r('/api/admin/settings',{body:{identical_wrong_threshold:'3'}});
  // late entry blocked
  await A.r('/api/admin/settings',{body:{start_at_ist:ist(Date.now()-11*60000)}});
  const s6=new C(); await reg(s6,6); const l6=await A.r('/api/admin/students?status=pending'); await A.r('/api/admin/students/status',{body:{ids:l6.rows.map(x=>x.id),status:'approved'}});
  await s6.r('/api/login',{body:{id:'9876543206',password:'password1'}});
  const lateEntry=await s6.r('/api/quiz/start',{body:{pledge:true}}); ok(lateEntry.status===403 && /Entry closed/.test(lateEntry.error),'entry after cutoff blocked');
  // results hidden
  ok((await s[0].r('/api/results/me')).published===false,'results hidden until published');
  let res=await A.r('/api/admin/results'); const by=Object.fromEntries(res.rows.map(r=>[r.name,r]));
  ok(by['Student 1'].score===3 && by['Student 2'].score===0.75 && by['Student 3'].score===2,'scores: 3, 0.75 (1 − 0.25 + 0), 2 (timeout = 0)');
  ok(by['Student 1'].rank===1,'fastest full score ranks first');
  ok([by['Student 4'],by['Student 5']].every(r=>r.notes.some(f=>/Shared IP/.test(f))),'shared IP noted for students 4 and 5');
  ok([by['Student 4'],by['Student 5']].every(r=>r.flags.some(f=>/Same IP AND identical wrong answers/.test(f))),'same IP + identical wrong answers flagged for 4 and 5');
  ok(!by['Student 1'].flags.some(f=>/identical/.test(f)),'no collusion flag for student 1');
  ok(by['Student 3'].flags.some(f=>/another device/.test(f)) && by['Student 3'].flags.some(f=>/Left the quiz screen 3/.test(f)) && by['Student 3'].flags.some(f=>/copy/.test(f)),'student 3: second device, 3 screen exits, copy attempt flagged');
  // key correction: accept A2 as well on slot 2 -> student 2 gains 1.25
  const items=(await A.r('/api/admin/items')).rows; const it2=items.find(i=>i.slot===2);
  await A.r(`/api/admin/items/${it2.id}/key`,{body:{accepted:[0,1],dropped:false}});
  res=await A.r('/api/admin/results'); ok(res.rows.find(r=>r.name==='Student 2').score===2,'key correction re-scores (0.75 → 2)');
  await A.r(`/api/admin/items/${it2.id}/key`,{body:{accepted:null,dropped:true}});
  res=await A.r('/api/admin/results'); ok(res.rows.find(r=>r.name==='Student 2').score===2 && res.rows.find(r=>r.name==='Student 3').score===2,'withdrawn item gives +1 to all');
  // disqualify student 5
  await A.r(`/api/admin/attempt/${by['Student 5'].attemptId}/review`,{body:{dq:true,reason:'test'}});
  await A.r('/api/admin/settings',{body:{results_status:'final',challenge_open:'1'}});
  const me=await s[1].r('/api/results/me'); ok(me.published && me.review.length===3 && me.review[0].correct.length>=1 && me.review[0].explanation==='e','student sees review with key and explanation');
  const ch=await s[1].r('/api/challenge',{body:{qIndex:0,text:'The key looks wrong because reasons.'}}); ok(ch.ok,'challenge submitted');
  ok((await s[1].r('/api/challenge',{body:{qIndex:0,text:'The key looks wrong because reasons.'}})).status===409,'duplicate challenge refused');
  const rl=await new C().r('/api/ranklist'); ok(rl.published && !rl.rows.some(r=>r.name==='Student 5'),'public rank list excludes disqualified');
  const cert=await s[0].r('/api/certificate'); ok(cert.ok && cert.award==='First Position','certificate: First Position for rank 1');
  const v=await new C().r('/api/verify/'+cert.code); ok(v.valid && v.name==='Student 1','certificate verifies');
  ok((await new C().r('/api/verify/YM27-0000000000')).valid===false,'fake certificate code rejected');
  ok((await s[4].r('/api/certificate')).status===403,'no certificate for disqualified');
  for(const e of ['registrations','results','responses','events','item_analysis']){const x=await A.r('/api/admin/export/'+e+'.csv');ok(x.status===200 && x.text.split('\n').length>1,'export '+e+'.csv')}
  const ia=await A.r('/api/admin/item-analysis'); ok(ia.items.length===3 && ia.n===5,'item analysis computed');
  ok((await new C().r('/api/admin/results')).status===401,'admin API needs login');
  console.log(`\nAll ${pass} checks passed.`);
})().catch(e=>{console.error('FAILED:',e.message);process.exit(1)});
