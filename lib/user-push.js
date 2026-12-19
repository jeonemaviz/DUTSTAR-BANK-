"use strict";
const crypto=require("crypto");
const schemaByPool=new WeakMap();
function dec(v){return Buffer.from(String(v||"").replace(/-/g,"+").replace(/_/g,"/"),"base64")}
function enc(v){return Buffer.from(v).toString("base64url")}
function vapidConfig(){
 const publicKey=String(process.env.WEB_PUSH_VAPID_PUBLIC_KEY||"").trim();
 const privateKey=String(process.env.WEB_PUSH_VAPID_PRIVATE_KEY||"").trim();
 if(!publicKey||!privateKey)return null;
 const raw=dec(publicKey);
 if(raw.length!==65||raw[0]!==4)throw new Error("Invalid VAPID public key.");
 return {publicKey,x:enc(raw.subarray(1,33)),y:enc(raw.subarray(33,65)),privateKey};
}
function ensureSchema(pool){
 if(!schemaByPool.has(pool))schemaByPool.set(pool,
  pool.query(`CREATE TABLE IF NOT EXISTS public.user_push_subscriptions(
   id bigserial PRIMARY KEY,user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
   endpoint text NOT NULL UNIQUE,p256dh text NOT NULL,auth text NOT NULL,user_agent text,
   created_at timestamptz NOT NULL DEFAULT now(),last_used_at timestamptz)`)
  .then(()=>pool.query("CREATE INDEX IF NOT EXISTS user_push_subscriptions_user_idx ON public.user_push_subscriptions(user_id)"))
  .then(()=>pool.query(`CREATE OR REPLACE FUNCTION public.dutstar_notify_user_notification() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
   BEGIN
    PERFORM pg_notify('dutstar_user_notification',json_build_object('userId',NEW.user_id,'category',COALESCE(NULLIF(NEW.category,''),'account'),'title',COALESCE(NULLIF(NEW.title,''),'Account update'),'body',left(COALESCE(NEW.body,''),240))::text);
    RETURN NEW;
   END; $$`))
  .then(()=>pool.query(`DROP TRIGGER IF EXISTS dutstar_user_notification_push ON public.user_notifications`))
  .then(()=>pool.query(`CREATE TRIGGER dutstar_user_notification_push AFTER INSERT ON public.user_notifications FOR EACH ROW EXECUTE FUNCTION public.dutstar_notify_user_notification()`))
  .then(()=>pool.query(`CREATE OR REPLACE FUNCTION public.dutstar_add_notification(
   p_user_id bigint,p_category text,p_title text,p_body text,p_data jsonb DEFAULT '{}'::jsonb
  ) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
  DECLARE new_id bigint;
  BEGIN
   INSERT INTO public.user_notifications(user_id,category,title,body,data)
   VALUES(p_user_id,COALESCE(NULLIF(p_category,''),'account'),COALESCE(NULLIF(p_title,''),'Account update'),COALESCE(p_body,''),COALESCE(p_data,'{}'::jsonb))
   RETURNING id INTO new_id;
   RETURN new_id;
  END; $$`))
  .then(()=>pool.query(`ALTER TABLE public.user_push_subscriptions ENABLE ROW LEVEL SECURITY; REVOKE ALL ON TABLE public.user_push_subscriptions FROM PUBLIC, anon, authenticated; GRANT ALL ON TABLE public.user_push_subscriptions TO postgres, service_role`))
  .then(()=>pool.query(`REVOKE ALL ON FUNCTION public.dutstar_add_notification(bigint,text,text,text,jsonb) FROM PUBLIC, anon, authenticated; GRANT EXECUTE ON FUNCTION public.dutstar_add_notification(bigint,text,text,text,jsonb) TO postgres, service_role`))
  .catch(e=>{schemaByPool.delete(pool);throw e}));
 return schemaByPool.get(pool);
}
function token(endpoint,cfg){
 const unsigned=enc(JSON.stringify({typ:"JWT",alg:"ES256"}))+"."+enc(JSON.stringify({aud:new URL(endpoint).origin,exp:Math.floor(Date.now()/1000)+43200,sub:process.env.WEB_PUSH_VAPID_SUBJECT||"mailto:support@dutstar.online"}));
 const key=crypto.createPrivateKey({key:{kty:"EC",crv:"P-256",x:cfg.x,y:cfg.y,d:cfg.privateKey,ext:true,key_ops:["sign"]},format:"jwk"});
 return unsigned+"."+enc(crypto.sign("sha256",Buffer.from(unsigned),{key,dsaEncoding:"ieee-p1363"}));
}
function encrypt(sub,payload){
 const clientRaw=dec(sub.p256dh),auth=dec(sub.auth);
 if(clientRaw.length!==65||clientRaw[0]!==4||auth.length<16)throw new Error("Invalid push subscription keys.");
 const pub=crypto.createPublicKey({key:{kty:"EC",crv:"P-256",x:enc(clientRaw.subarray(1,33)),y:enc(clientRaw.subarray(33,65)),ext:true},format:"jwk"});
 const ephemeral=crypto.generateKeyPairSync("ec",{namedCurve:"prime256v1"}),jwk=ephemeral.publicKey.export({format:"jwk"});
 const serverRaw=Buffer.concat([Buffer.from([4]),dec(jwk.x),dec(jwk.y)]);
 const shared=crypto.diffieHellman({privateKey:ephemeral.privateKey,publicKey:pub});
 const ikm=Buffer.from(crypto.hkdfSync("sha256",shared,auth,Buffer.concat([Buffer.from("WebPush: info\0"),clientRaw,serverRaw]),32));
 const salt=crypto.randomBytes(16),cek=Buffer.from(crypto.hkdfSync("sha256",ikm,salt,Buffer.from("Content-Encoding: aes128gcm\0"),16));
 const nonce=Buffer.from(crypto.hkdfSync("sha256",ikm,salt,Buffer.from("Content-Encoding: nonce\0"),12));
 const cipher=crypto.createCipheriv("aes-128-gcm",cek,nonce);
 const body=Buffer.concat([cipher.update(Buffer.concat([Buffer.from(JSON.stringify(payload)),Buffer.from([2])])),cipher.final(),cipher.getAuthTag()]);
 const header=Buffer.alloc(21);salt.copy(header);header.writeUInt32BE(4096,16);header[20]=serverRaw.length;
 return Buffer.concat([header,serverRaw,body]);
}
async function sendOne(sub,payload,cfg){
 if(new URL(sub.endpoint).protocol!=="https:")throw new Error("HTTPS push endpoint required.");
 return fetch(sub.endpoint,{method:"POST",headers:{Authorization:"vapid t="+token(sub.endpoint,cfg)+", k="+cfg.publicKey,"Content-Type":"application/octet-stream","Content-Encoding":"aes128gcm",TTL:"86400",Urgency:"normal"},body:encrypt(sub,payload),signal:AbortSignal.timeout(10000)});
}
async function sendUserPush(pool,userId,payload){
 let cfg;try{cfg=vapidConfig()}catch(e){console.error("Push configuration:",e.message);return}
 if(!cfg)return;
 try{
  await ensureSchema(pool);
  const rows=await pool.query("SELECT id,endpoint,p256dh,auth FROM public.user_push_subscriptions WHERE user_id=$1",[userId]);
  await Promise.all(rows.rows.map(async sub=>{try{const r=await sendOne(sub,payload,cfg);if(r.status===404||r.status===410)await pool.query("DELETE FROM public.user_push_subscriptions WHERE id=$1",[sub.id]);else if(r.ok)await pool.query("UPDATE public.user_push_subscriptions SET last_used_at=now() WHERE id=$1",[sub.id]);else console.warn("Push provider HTTP",r.status)}catch(e){console.warn("Push delivery:",e.message)}}));
 }catch(e){console.error("Push dispatch:",e.message)}
}
module.exports={ensureSchema,vapidConfig,sendUserPush};
