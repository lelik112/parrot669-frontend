const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm');
const {pathToFileURL}=require('node:url'), path=require('node:path');
const read=rel=>fs.readFileSync(path.join(__dirname,'..',rel),'utf8');
const workerSource=read('src/index.js').replace('export default {','globalThis.worker = {');
const first='9007199254740992', second='9007199254740993', max='9223372036854775807';
const uuid='11111111-1111-4111-8111-111111111111', client='33333333-3333-4333-8333-333333333333';
const origin='https://frontend.example.test', apiOrigin='https://backend.example.test';
const env={PUBLIC_ORIGIN:origin,API_ORIGIN:apiOrigin};
function worker(){
  const calls=[];
  const c={URL,URLSearchParams,Headers,Response,Request,console,fetch:async(url,init)=>{
    calls.push({url:String(url),method:init.method,body:init.body?await new Response(init.body).text():null});
    return Response.json({id:new URL(url).pathname.match(/\d{16,19}/)?.[0]??uuid});
  }};
  vm.runInNewContext(workerSource,c,{timeout:2000});
  return {calls,request:(p,method='GET',body)=>c.worker.fetch(new Request(origin+p,{method,
    headers:{Origin:origin,'Content-Type':'application/json'},...(body?{body}:{} )}),env)};
}
for(const id of [first,second,max]){
  test('exact string round trip for messages, calendars, listings and periods: '+id,async()=>{
    const w=worker();
    for(const [prefix,route,method] of [
      ['/api/messaging','/conversations/'+id,'GET'],
      ['/api/messaging','/conversations/'+id+'/messages','POST'],
      ['/api/messaging','/conversations/'+id+'/read','PUT'],
      ['/api/host','/calendars/'+id+'/activate','POST'],
      ['/api/host','/calendars/'+id+'/verification','GET'],
      ['/api/host','/calendars/'+id+'/verification/check','POST'],
      ['/api/host','/listings/'+id,'PUT'],
      ['/api/host','/availability/'+id,'PUT'],
      ['/api/host','/unavailability/'+id,'DELETE']
    ]){
      const body=method==='POST'?JSON.stringify({clientMessageId:client}):undefined;
      const res=await w.request(prefix+route,method,body);
      assert.equal(res.status,200);
      assert.deepEqual(await res.json(),{id});
      assert.deepEqual(w.calls.at(-1),{url:apiOrigin+(prefix==='/api/host'?'/api':prefix)+route,method,body:body??null});
    }
  });
}
test('route family separates property UUID and canonical positive bigint strings',async()=>{
  const w=worker();
  for(const id of ['0','01','-1','+1','1.1','1e3','%31','9223372036854775808','99999999999999999999',uuid]){
    assert.equal((await w.request('/api/messaging/conversations/'+id)).status,404,id);
    assert.equal((await w.request('/api/host/calendars/'+id+'/activate','POST')).status,404,id);
  }
  for(const p of ['/api/messaging/conversations/for-property/','/api/messaging/contact-options/']){
    assert.equal((await w.request(p+first)).status,404);
    assert.equal((await w.request(p+uuid)).status,200);
  }
  assert.equal((await w.request('/api/host/properties/'+first+'/calendars')).status,404);
  assert.equal((await w.request('/api/host/properties/'+uuid+'/calendars')).status,200);
  assert.equal(w.calls.length,3);
});
function snippet(s,from,to){
  const i=s.indexOf(from), j=s.indexOf(to,i+from.length);
  assert(i>=0 && j>i,from);
  return s.slice(i,j);
}
const messageSource=read('public/assets/messages.js');
const user='P669-AAAA-AAAA-AAAA-AAAA';
const messageContext={window:{ParrotCore:{isParrotId:x=>x===user}}};
vm.runInNewContext(snippet(messageSource,'  const uuid','  let actor')+'; globalThis.ack=sendAcknowledged;',messageContext,{timeout:2000});
test('send ACK distinguishes adjacent bigint IDs and requires the original client UUID',()=>{
  const payload={clientMessageId:client,body:'fixture'};
  const attempt={endpoint:'/conversations',payload};
  const msg={senderProfileId:user,clientMessageId:client,body:payload.body,sequence:1,from:null,to:null,createdAt:'2026-11-28T10:00:00Z'};
  for(const id of [first,second,max]){
    assert.equal(messageContext.ack({conversationId:id,message:{...msg,id}},attempt,user),true);
    assert.equal(messageContext.ack({...msg,id},{...attempt,endpoint:'/conversations/'+id+'/messages'},user),true);
  }
  for(const invalid of [JSON.parse(second),uuid,'01','0','9223372036854775808']){
    assert.equal(messageContext.ack({conversationId:invalid,message:{...msg,id:second}},attempt,user),false);
    assert.equal(messageContext.ack({conversationId:second,message:{...msg,id:invalid}},attempt,user),false);
  }
  assert.equal(messageContext.ack({conversationId:second,message:{...msg,id:second,clientMessageId:second}},attempt,user),false);
});
const hostSource=read('public/assets/host.js');
function hostContext(order,reply){
  const a={id:'property-a',calendars:[{id:'1'}]}, b={id:'property-b',calendars:[{id:'10'}]};
  const props=order===0?[a,b]:[b,a], observations=[];
  const h={state:{authenticated:true,properties:props},tr:x=>x,hostPropertyWrites:new Map(),hostResourceVersions:new WeakMap(),
    dashboardVersion:0,hostCore:{session:{epoch:1,request:(path,opts)=>{
      observations.push({path,opts,locks:[...h.hostPropertyWrites.keys()]});
      return reply?reply():Promise.resolve('ok');
    }}}};
  vm.runInNewContext(snippet(hostSource,'async function api(','\nfunction setBusy')+'; globalThis.api=api;',h,{timeout:2000});
  return {a,b,observations,h};
}
for(const order of [0,1]){
  test('Host locks only exact ID 10, with property ordering '+order,async()=>{
    const {a,b,h,observations}=hostContext(order);
    assert.equal(await h.api('/calendars/10/sync',{method:'POST'}),'ok');
    assert.deepEqual(observations[0].locks,[b.id]);
    assert.equal(h.hostResourceVersions.has(a),false);
    assert.equal(h.hostResourceVersions.get(b),1);
    assert.equal(h.hostPropertyWrites.size,0);
  });
}
test('Host rejects pending results for removed or replaced calendars but not unrelated removals',async()=>{
  for(const how of ['remove','replace','unrelated']){
    let resolve;
    const {a,b,h}=hostContext(0,()=>new Promise(r=>{resolve=r}));
    const pending=h.api('/calendars/10/verification');
    if(how==='remove') b.calendars=[];
    if(how==='replace') b.calendars=[{id:'10'}];
    if(how==='unrelated') a.calendars=[];
    resolve('fixture');
    if(how==='unrelated') assert.equal(await pending,'fixture');
    else await assert.rejects(pending,error=>error.kind==='stale');
  }
});
test('Host snapshot accepts adjacent live IDs, rejects numeric and duplicates',()=>{
  const h={};
  vm.runInNewContext(snippet(hostSource,'const isHostResourceId','let propertyNavigationId')+
    snippet(hostSource,'function calendarSnapshot','function calendarRevision')+'; globalThis.snap=calendarSnapshot;',h,{timeout:2000});
  const cal=id=>({id,provider:'Airbnb',enabled:true,mode:'Active',revision:0,status:'Connected'});
  assert.equal(h.snap({calendars:[cal(first),cal(second)]}),true);
  assert.equal(h.snap({calendars:[cal(first),cal(first)]}),false);
  assert.equal(h.snap({calendars:[cal(JSON.parse(second))]}),false);
});
test('profile return preserves exact conversation string and account boundary',async()=>{
  const {profileReturnContext}=await import(pathToFileURL(path.join(__dirname,'../public/assets/profile-navigation.js')).href);
  const run=(id,accountId='fixture-account')=>profileReturnContext({accountId,search:'?fromMessages=1',hash:'#host-profile',now:50,storage:{
    getItem:()=>JSON.stringify({accountId:'fixture-account',conversationId:id,savedAt:49})
  }});
  assert.equal(run(first).conversationId,first);
  assert.equal(run(second).conversationId,second);
  assert.equal(run(JSON.parse(second)),null);
  assert.equal(run(second,'other'),null);
});
test('local messaging fixture commits once after a raw numeric ACK and returns the same quoted IDs on retry',async()=>{
  const {createAuthMessagingFixture}=require('./e2e/auth-messaging-fixture.cjs');
  let attempt=0;
  const fx=createAuthMessagingFixture({acknowledge:value=>++attempt===1?
    JSON.stringify({...value,conversationId:'__RAW_ID__'}).replace('"__RAW_ID__"',second):value});
  let handle;
  await fx.install({route:async(pattern,fn)=>{if(pattern==='**/api/**')handle=fn;}},'a');
  const post=(endpoint,data)=>handle({
    request:()=>({url:()=>origin+endpoint,method:()=> 'POST',postDataJSON:()=>data}),
    fulfill:response=>response
  });
  try {
    await post('/api/host/auth/login',{login:fx.identities.a.username,password:'fixture-only-pass'});
    const payload={propertyId:fx.ids.property,clientMessageId:client,body:'same draft'};
    const wrong=await post('/api/messaging/conversations',payload);
    assert.match(wrong.body,/"conversationId":9007199254740993[,}]/);
    assert.equal(messageContext.ack(JSON.parse(wrong.body),{endpoint:'/conversations',payload},fx.ids.profileA),false);
    const right=await post('/api/messaging/conversations',payload);
    assert.equal(right.json.conversationId,second);
    assert.equal(right.json.message.id,first);
    assert.equal(right.json.message.clientMessageId,client);
    assert.equal(fx.snapshot().messages.length,1);
  }finally{fx.cleanup();}
});
