import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchMDBListMovie, getMDBListAccountStatus } from '../mdblist.js';

test('MDBList calls an available account and normalizes independent score sources', async () => {
  const original = globalThis.fetch;
  let used = '';
  globalThis.fetch = async url => {
    used = new URL(url).searchParams.get('apikey');
    return new Response(JSON.stringify({title:'Sample',ratings:[
      {source:'tomatoes',value:81,classification:'Generally Favorable'},
      {source:'metacritic',value:74},
      {source:'trakt',value:7.2}
    ],keywords:['Drama','drama','Mystery']}), {status:200,headers:{'content-type':'application/json','X-RateLimit-Limit':'1000','X-RateLimit-Remaining':'999','X-RateLimit-Reset':String(Math.floor(Date.now()/1000)+3600)}});
  };
  try {
    const env={MDBL_API_KEY_1:'key-one',MDBL_API_KEY_2:'key-two',MDBL_API_KEY_3:'key-three'};
    const result=await fetchMDBListMovie(env,'tt0111161');
    assert.equal(used,'key-one');
    assert.equal(result.ratings.rotten_tomatoes_tomatometer.value,81);
    assert.equal(result.ratings.rotten_tomatoes_tomatometer.classification,'Generally Favorable');
    assert.equal(result.ratings.metacritic_metascore.value,74);
    assert.equal(result.ratings.trakt.value,7.2);
    assert.deepEqual(result.keywords,['Drama','drama','Mystery']);
    const status = await getMDBListAccountStatus(env);
    assert.equal(status[0].dailyCount, 1, 'successful reservation must remain counted');
    assert.equal(status[0].apiDailyLimit, 1000);
    assert.equal(status[0].apiDailyRemaining, 999);
  } finally { globalThis.fetch=original; }
});

test('MDBList 429 cools down that account and fails over to the next pool', async () => {
  const original=globalThis.fetch; const keys=[];
  globalThis.fetch=async url=>{
    const key=new URL(url).searchParams.get('apikey'); keys.push(key);
    if(key==='quota-key') return new Response('{}',{status:429,headers:{'Retry-After':'120'}});
    return new Response(JSON.stringify({title:'Fallback',ratings:[]}),{status:200,headers:{'content-type':'application/json'}});
  };
  try {
    const startedAt = Math.floor(Date.now()/1000);
    const env={MDBL_API_KEY_2:'quota-key',MDBL_API_KEY_3:'healthy-key'};
    const result=await fetchMDBListMovie(env,'tt0111161');
    assert.equal(result.account_no,3);
    assert.deepEqual(keys,['quota-key','healthy-key']);
    const status=await getMDBListAccountStatus(env);
    assert.ok(status[1].cooldownUntil>=startedAt+120, '429 Retry-After must be persisted for the full requested duration');
  } finally {globalThis.fetch=original;}
});


test('MDBList worker can pin requests to its assigned account pool', async () => {
  const original = globalThis.fetch;
  let used = '';
  globalThis.fetch = async url => {
    used = new URL(url).searchParams.get('apikey');
    return new Response(JSON.stringify({ title: 'Pinned', ratings: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const env = { MDBL_API_KEY_1: 'first', MDBL_API_KEY_2: 'second', MDBL_API_KEY_3: 'third' };
    const result = await fetchMDBListMovie(env, 'tt0111161', null, { accountNo: 3 });
    assert.equal(used, 'third');
    assert.equal(result.account_no, 3);
  } finally { globalThis.fetch = original; }
});

test('MDBList source fetch falls back to in-memory quota tracking when D1 daily row writes are exhausted', async () => {
  const original = globalThis.fetch;
  let sourceCalls = 0;
  const quotaDb = {
    prepare() {
      return {
        bind() { return this; },
        async first() { throw new Error("Your account has exceeded D1's free tier daily row write limit."); },
        async run() { throw new Error("Your account has exceeded D1's free tier daily row write limit."); }
      };
    }
  };
  globalThis.fetch = async url => {
    sourceCalls++;
    assert.equal(new URL(url).searchParams.get('apikey'), 'quota-mdblist-key');
    return new Response(JSON.stringify({ title: 'Temporary result', ratings: [{ source: 'tomatoes', value: 88 }] }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
  try {
    const result = await fetchMDBListMovie({ DB: quotaDb, MDBL_API_KEY_1: 'quota-mdblist-key' }, 'tt0111161');
    assert.equal(sourceCalls, 1);
    assert.equal(result.ratings.rotten_tomatoes_tomatometer.value, 88);
    const status = await getMDBListAccountStatus({ DB: quotaDb, MDBL_API_KEY_1: 'quota-mdblist-key' });
    assert.ok(status[0].dailyCount >= 1, 'the in-memory reservation remains visible when D1 cannot be written');
  } finally { globalThis.fetch = original; }
});
