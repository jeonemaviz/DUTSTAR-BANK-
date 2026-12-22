"use strict";
const express = require("express");
const crypto = require("crypto");
const { sendAdminPush } = require("./lib/admin-push");

module.exports = function createMailboxBackend({ pool, current, admin }) {
  const router = express.Router();
  const ADDRESS = String(process.env.MAILBOX_ADDRESS || "support@dutstar.online").trim().toLowerCase();
  const clean = (v, n=500) => String(v == null ? "" : v).trim().slice(0,n);
  const fail = (res, code, message) => res.status(code).json({ error: message });
  const wrap = fn => (req,res,next) => Promise.resolve(fn(req,res,next)).catch(next);
  const ensureSchema = pool.query(`CREATE TABLE IF NOT EXISTS public.admin_mailbox_messages (
    id bigserial PRIMARY KEY, provider_message_id text UNIQUE, rfc_message_id text, thread_key text NOT NULL,
    direction text NOT NULL CHECK(direction IN ('inbound','outbound')),
    folder text NOT NULL DEFAULT 'inbox' CHECK(folder IN ('inbox','sent','drafts','archive','trash')),
    from_email text NOT NULL, from_name text, to_emails jsonb NOT NULL DEFAULT '[]'::jsonb,
    cc_emails jsonb NOT NULL DEFAULT '[]'::jsonb, subject text NOT NULL DEFAULT '(no subject)',
    text_body text NOT NULL DEFAULT '', html_body text, preview text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'received' CHECK(status IN ('received','queued','sent','failed','draft')),
    is_read boolean NOT NULL DEFAULT false, in_reply_to text, attachments jsonb NOT NULL DEFAULT '[]'::jsonb,
    sent_at timestamptz, received_at timestamptz, created_by bigint REFERENCES public.users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
  )`).then(()=>pool.query("ALTER TABLE public.admin_mailbox_messages ADD COLUMN IF NOT EXISTS rfc_message_id text"))
    .then(()=>pool.query("CREATE INDEX IF NOT EXISTS admin_mailbox_folder_date_idx ON public.admin_mailbox_messages(folder,created_at DESC)"))
    .then(()=>pool.query("CREATE INDEX IF NOT EXISTS admin_mailbox_thread_idx ON public.admin_mailbox_messages(thread_key,created_at ASC)"))
    .then(()=>pool.query("CREATE TABLE IF NOT EXISTS public.vault_mailbox_messages(id bigserial PRIMARY KEY,user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,direction text NOT NULL CHECK(direction IN ('inbound','outbound')),from_email text NOT NULL,to_emails jsonb NOT NULL DEFAULT '[]'::jsonb,subject text NOT NULL DEFAULT '(no subject)',text_body text NOT NULL DEFAULT '',provider_message_id text UNIQUE,is_read boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now())"))
    .then(()=>pool.query("CREATE TABLE IF NOT EXISTS public.vault_mailbox_addresses(id bigserial PRIMARY KEY,user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,local_part text NOT NULL UNIQUE,created_at timestamptz NOT NULL DEFAULT now())"));
  async function sendWithResend(message) {
    if (!process.env.RESEND_API_KEY) throw new Error("Outbound email is not configured. Add RESEND_API_KEY to this Railway environment.");
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(25000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = result.message || result.error || ("Resend API returned " + response.status);
      throw new Error("Resend could not send the email: " + String(detail).slice(0, 300));
    }
    if (!result.id) throw new Error("Resend accepted no message ID for the outgoing email.");
    return result.id;
  }
  const escapeHtml = value => String(value == null ? "" : value).replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
  function buildSupportEmailHtml(message, template={}) {
    const bodyText=String(template.body||"{{message}}").replace(/\{\{message\}\}/g,String(message||""));const paragraphs=bodyText.split(/\r?\n/).map(line=>line?escapeHtml(line):"&nbsp;").join("<br>");
    const accent=/^#[0-9a-f]{6}$/i.test(template.accent||"")?template.accent:"#c8a65a";
    const background=/^#[0-9a-f]{6}$/i.test(template.background||"")?template.background:"#f3f6fa";
    const title=escapeHtml(template.bannerTitle||"DUTSTAR BANK"),subtitle=escapeHtml(template.bannerSubtitle||"OFFICIAL CUSTOMER SUPPORT"),heading=escapeHtml(template.heading||"");
    return '<!doctype html><html><body style="margin:0;padding:0;background:'+background+';font-family:Arial,Helvetica,sans-serif;color:#243247;">'+
      '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:'+background+';padding:28px 12px;"><tr><td align="center">'+
      '<table role="presentation" width="600" cellspacing="0" cellpadding="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #e3e9f0;border-radius:12px;overflow:hidden;">'+
      '<tr><td style="background:#102b4e;padding:24px 30px;border-bottom:4px solid '+accent+';"><div style="font-size:22px;line-height:28px;font-weight:700;letter-spacing:1.2px;color:#ffffff;">'+title+'</div><div style="font-size:11px;letter-spacing:2px;color:#d9e2ee;margin-top:5px;">'+subtitle+'</div></td></tr>'+
      '<tr><td style="padding:30px;font-size:15px;line-height:1.75;color:#26364a;overflow-wrap:anywhere;">'+(heading?'<h2>'+heading+'</h2>':'')+paragraphs+'</td></tr>'+
      '<tr><td style="padding:20px 30px;background:#f7f9fc;border-top:1px solid #e7edf4;"><div style="font-size:14px;font-weight:700;color:#102b4e;">DUTSTAR BANK Support</div><div style="font-size:12px;line-height:1.8;color:#65758a;margin-top:6px;">This email was sent by the DUTSTAR BANK support team.<br>Contact: <a href="mailto:'+escapeHtml(ADDRESS)+'">'+escapeHtml(ADDRESS)+'</a><br><a href="https://dutstar.online/support">Visit DUTSTAR in-app Support Centre</a><br><a href="https://dutstar.online">dutstar.online</a></div><div style="font-size:11px;color:#8995a5;margin-top:14px;">Please do not share your password, one-time codes or transaction PIN by email.</div></td></tr>'+
      '</table><div style="font-size:10px;color:#98a3b1;padding:14px 8px;">© DUTSTAR BANK. All rights reserved.</div></td></tr></table></body></html>';
  }
  const parseAddress = value => {
    const match=String(value||"").match(/<([^>]+)>/);
    return (match?match[1]:String(value||"")).trim().toLowerCase();
  };
  const verifyWebhook = (req) => {
    const secret=process.env.RESEND_WEBHOOK_SECRET;
    if(!secret || !req.rawBody) return false;
    const id=req.get("svix-id"), timestamp=req.get("svix-timestamp"), signatures=req.get("svix-signature");
    if(!id||!timestamp||!signatures||!/^\d+$/.test(timestamp))return false;
    if(Math.abs(Date.now()/1000-Number(timestamp))>300)return false;
    let key;
    try{key=Buffer.from(secret.replace(/^whsec_/,""),"base64")}catch{return false}
    const signed=Buffer.concat([Buffer.from(id+"."+timestamp+"."),req.rawBody]);
    const expected=crypto.createHmac("sha256",key).update(signed).digest("base64");
    return signatures.split(" ").some(part=>{
      const [version,value]=part.split(",");
      if(version!=="v1"||!value)return false;
      const a=Buffer.from(value),b=Buffer.from(expected);
      return a.length===b.length&&crypto.timingSafeEqual(a,b);
    });
  };
  async function receive(eventData) {
    const emailId=clean(eventData.email_id,180);
    if(!emailId)return;
    const exists=await pool.query("SELECT id FROM public.admin_mailbox_messages WHERE provider_message_id=$1",[emailId]);
    if(exists.rowCount)return;
    const response=await fetch("https://api.resend.com/emails/receiving/"+encodeURIComponent(emailId),{headers:{Authorization:"Bearer "+process.env.RESEND_API_KEY,Accept:"application/json"},signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw new Error("Resend receiving API returned "+response.status);
    const payload=await response.json(), mail=payload.data||payload;
    const to=Array.isArray(mail.to)?mail.to:(Array.isArray(eventData.to)?eventData.to:[]);
    const vaultRecipients=to.map(parseAddress).filter(x=>/@dutstar\.online$/.test(x)&&x!==ADDRESS);for(const recipient of vaultRecipients){const local=recipient.split("@")[0];const owner=(await pool.query("SELECT user_id FROM public.vault_mailbox_addresses WHERE local_part=$1",[local])).rows[0];if(owner){await pool.query("INSERT INTO public.vault_mailbox_messages(user_id,direction,from_email,to_emails,subject,text_body,provider_message_id) VALUES($1,'inbound',$2,$3::jsonb,$4,$5,$6) ON CONFLICT(provider_message_id) DO NOTHING",[owner.user_id,parseAddress(mail.from||eventData.from),JSON.stringify([recipient]),clean(mail.subject||eventData.subject,500)||"(no subject)",clean(mail.text||mail.html?.replace(/<[^>]*>/g," ")||"",100000),emailId]);}}
    if(!to.some(x=>parseAddress(x)===ADDRESS))return;
    const from=clean(mail.from||eventData.from,320);
    const fromEmail=parseAddress(from);
    const subject=clean(mail.subject||eventData.subject,500)||"(no subject)";
    const body=clean(mail.text||mail.html?.replace(/<[^>]*>/g," ")||"",100000);
    const threadKey=crypto.createHash("sha256").update(fromEmail+"|"+subject.toLowerCase().replace(/^(re|fw|fwd):\s*/i,"")).digest("hex");
    const attachments=Array.isArray(mail.attachments)?mail.attachments.map(a=>({id:clean(a.id,180),filename:clean(a.filename,180),content_type:clean(a.content_type,120),size:Number(a.size||0)})): (eventData.attachments||[]);
    const inserted = await pool.query(`INSERT INTO public.admin_mailbox_messages(provider_message_id,rfc_message_id,thread_key,direction,folder,from_email,from_name,to_emails,cc_emails,subject,text_body,html_body,preview,status,attachments,received_at)
      VALUES($1,$2,$3,'inbound','inbox',$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,'received',$12::jsonb,COALESCE($13::timestamptz,now()))
      ON CONFLICT(provider_message_id) DO NOTHING`,[emailId,clean(mail.message_id||mail.messageId,998),threadKey,fromEmail,from.includes("<")?from.slice(0,from.indexOf("<")).trim():null,JSON.stringify(to),JSON.stringify(mail.cc||eventData.cc||[]),subject,body,typeof mail.html==="string"?mail.html.slice(0,150000):null,body.slice(0,240),JSON.stringify(attachments),mail.created_at||eventData.created_at||null]);
    if(inserted.rowCount) sendAdminPush(pool,{title:"New DUTSTAR support email",body:"A new email has arrived in the support mailbox. Open Admin Mailbox to read it.",page:"Mailbox",tag:"mailbox-"+emailId,category:"mailboxEmails"}).catch(()=>{});
  }
  router.post("/mailbox/webhook",wrap(async(req,res)=>{
    if(!verifyWebhook(req))return fail(res,400,"Invalid webhook signature.");
    const event=req.body||{};
    if(event.type!=="email.received")return res.json({ok:true,ignored:true});
    try{await ensureSchema;await receive(event.data||{});return res.json({ok:true})}
    catch(error){console.error("Mailbox inbound processing failed:",error.message);return fail(res,500,"Inbound email could not be processed; provider may retry.")}
  }));
  router.use("/mailbox",current,admin);
  router.get("/mailbox",wrap(async(req,res)=>{
    await ensureSchema;
    const folder=["inbox","drafts","archive","trash"].includes(req.query.folder)?req.query.folder:"inbox";
    const search=clean(req.query.q,120);
    const result=await pool.query(\`SELECT id,direction,folder,from_email,from_name,to_emails,subject,preview,status,is_read,attachments,created_at,sent_at,received_at,thread_key
      FROM public.admin_mailbox_messages WHERE (($1='inbox' AND folder IN ('inbox','sent')) OR folder=$1) AND ($2='' OR subject ILIKE '%'||$2||'%' OR from_email ILIKE '%'||$2||'%' OR preview ILIKE '%'||$2||'%')
      ORDER BY created_at DESC LIMIT 300\`,[folder,search]);
    const counts=await pool.query("SELECT CASE WHEN folder IN ('inbox','sent') THEN 'inbox' ELSE folder END AS folder,count(*)::int AS count,count(*) FILTER(WHERE folder='inbox' AND is_read=false)::int AS unread FROM public.admin_mailbox_messages WHERE folder IN ('inbox','sent','drafts','archive','trash') GROUP BY 1");
    res.json({messages:result.rows,counts:counts.rows,address:ADDRESS});
  }));
  router.get("/mailbox/:id",wrap(async(req,res)=>{
    await ensureSchema;
    const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<=0)return fail(res,400,"Invalid email.");
    const row=(await pool.query("SELECT * FROM public.admin_mailbox_messages WHERE id=$1",[id])).rows[0];
    if(!row)return fail(res,404,"Email not found.");
    if(row.folder==="inbox"&&!row.is_read)await pool.query("UPDATE public.admin_mailbox_messages SET is_read=true,updated_at=now() WHERE id=$1",[id]);
    res.json(row);
  }));
  router.post("/mailbox/send",wrap(async(req,res)=>{
    await ensureSchema;
    const to=Array.isArray(req.body.to)?req.body.to.map(x=>clean(x,254).toLowerCase()).filter(Boolean):[clean(req.body.to,254).toLowerCase()].filter(Boolean);
    const cc=Array.isArray(req.body.cc)?req.body.cc.map(x=>clean(x,254).toLowerCase()).filter(Boolean):[];
    const subject=clean(req.body.subject,500),text=clean(req.body.text,100000),replyToId=Number(req.body.replyToId||0);
    if(!to.length||to.length>20||to.some(x=>!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x))||cc.some(x=>!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x)))return fail(res,400,"Enter valid recipient email addresses.");
    if(!subject||!text)return fail(res,400,"Subject and message are required.");
    if(cc.length>20)return fail(res,400,"Too many CC recipients.");
    let parent=null;if(replyToId){parent=(await pool.query("SELECT * FROM public.admin_mailbox_messages WHERE id=$1",[replyToId])).rows[0];if(!parent)return fail(res,404,"Reply email not found.")}
    const threadKey=parent?parent.thread_key:crypto.createHash("sha256").update(to.slice().sort().join(",")+"|"+subject.toLowerCase().replace(/^(re|fw|fwd):\s*/i,"")).digest("hex");
    const settingsRow=(await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];const supportTemplate=(settingsRow?.settings?.emailTemplates?.support?.enabled===false?{}:settingsRow?.settings?.emailTemplates?.support)||{};const messageId=await sendWithResend({from:"DUTSTAR BANK Support <"+ADDRESS+">",to,cc,subject:(supportTemplate.enabled&&supportTemplate.subject?supportTemplate.subject:subject).slice(0,500),text,html:buildSupportEmailHtml(text,supportTemplate),reply_to:ADDRESS,headers:parent&&(parent.rfc_message_id||parent.provider_message_id)?{"In-Reply-To":parent.rfc_message_id||parent.provider_message_id,"References":parent.rfc_message_id||parent.provider_message_id}:undefined});
    const row=(await pool.query(`INSERT INTO public.admin_mailbox_messages(provider_message_id,rfc_message_id,thread_key,direction,folder,from_email,to_emails,cc_emails,subject,text_body,preview,status,is_read,sent_at,created_by)
      VALUES($1,$1,$2,'outbound','sent',$3,$4::jsonb,$5::jsonb,$6,$7,$8,'sent',true,now(),$9) RETURNING id,subject,to_emails,status,sent_at`,[clean(messageId,240),threadKey,ADDRESS,JSON.stringify(to),JSON.stringify(cc),subject,text,text.slice(0,240),req.user.id])).rows[0];
    await pool.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,'ADMIN_MAIL_SENT',$2)",[req.user.id,"Sent mailbox email to "+to.join(", ")+" · "+subject.slice(0,120)]);
    res.status(201).json({ok:true,message:row,messageId});
  }));
  router.post("/mailbox/drafts",wrap(async(req,res)=>{
    await ensureSchema;
    const to=Array.isArray(req.body.to)?req.body.to:[clean(req.body.to,254)].filter(Boolean);
    const subject=clean(req.body.subject,500),text=clean(req.body.text,100000);
    const id=Number(req.body.id||0);
    if(id){const saved=await pool.query("UPDATE public.admin_mailbox_messages SET to_emails=$1::jsonb,subject=$2,text_body=$3,preview=$4,updated_at=now() WHERE id=$5 AND folder='drafts' RETURNING id",[JSON.stringify(to),subject,text,text.slice(0,240),id]);if(!saved.rowCount)return fail(res,404,"Draft not found.");return res.json({ok:true,id})}
    const key=crypto.randomUUID();
    const row=(await pool.query("INSERT INTO public.admin_mailbox_messages(thread_key,direction,folder,from_email,to_emails,subject,text_body,preview,status,created_by) VALUES($1,'outbound','drafts',$2,$3::jsonb,$4,$5,$6,'draft',$7) RETURNING id",[key,ADDRESS,JSON.stringify(to),subject||"(no subject)",text,text.slice(0,240),req.user.id])).rows[0];
    res.status(201).json({ok:true,id:row.id});
  }));
  router.patch("/mailbox/:id",wrap(async(req,res)=>{
    await ensureSchema;const id=Number(req.params.id),folder=clean(req.body.folder,20);
    if(!Number.isSafeInteger(id)||id<=0||!["inbox","sent","drafts","archive","trash"].includes(folder))return fail(res,400,"Invalid mailbox update.");
    const row=await pool.query("UPDATE public.admin_mailbox_messages SET folder=$1,updated_at=now() WHERE id=$2 RETURNING id,folder",[folder,id]);
    if(!row.rowCount)return fail(res,404,"Email not found.");res.json({ok:true,...row.rows[0]});
  }));
  router.delete("/mailbox/trash",wrap(async(req,res)=>{
    await ensureSchema;
    const result=await pool.query("DELETE FROM public.admin_mailbox_messages WHERE folder='trash' RETURNING id");
    await pool.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,'ADMIN_MAILBOX_TRASH_EMPTIED',$2)",[req.user.id,"Permanently deleted "+result.rowCount+" trashed mailbox message(s)."]);
    res.json({ok:true,deleted:result.rowCount});
  }));
  router.delete("/mailbox/:id",wrap(async(req,res)=>{
    await ensureSchema;const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<=0)return fail(res,400,"Invalid email.");
    const row=await pool.query("UPDATE public.admin_mailbox_messages SET folder='trash',updated_at=now() WHERE id=$1 RETURNING id",[id]);
    if(!row.rowCount)return fail(res,404,"Email not found.");res.json({ok:true});
  }));
  router.get("/mailbox/thread/:key",wrap(async(req,res)=>{await ensureSchema;const key=clean(req.params.key,128);if(!key)return fail(res,400,"Invalid conversation.");const result=await pool.query("SELECT id,direction,folder,from_email,from_name,to_emails,cc_emails,subject,text_body,preview,status,is_read,attachments,created_at,sent_at,received_at,thread_key FROM public.admin_mailbox_messages WHERE thread_key=$1 ORDER BY created_at ASC",[key]);if(!result.rowCount)return fail(res,404,"Conversation not found.");await pool.query("UPDATE public.admin_mailbox_messages SET is_read=true,updated_at=now() WHERE thread_key=$1 AND folder='inbox'",[key]);res.json(result.rows)}));
  router.patch("/mailbox/thread/:key",wrap(async(req,res)=>{
    await ensureSchema;const key=clean(req.params.key,128),folder=clean(req.body.folder,20);
    if(!key||!["inbox","sent","drafts","archive","trash"].includes(folder))return fail(res,400,"Invalid conversation update.");
    const result=await pool.query("UPDATE public.admin_mailbox_messages SET folder=$1,updated_at=now() WHERE thread_key=$2 RETURNING id",[folder,key]);
    if(!result.rowCount)return fail(res,404,"Conversation not found.");res.json({ok:true,updated:result.rowCount,folder});
  }));
  router.delete("/mailbox/thread/:key",wrap(async(req,res)=>{
    await ensureSchema;const key=clean(req.params.key,128);
    if(!key)return fail(res,400,"Invalid conversation.");
    const result=await pool.query("DELETE FROM public.admin_mailbox_messages WHERE thread_key=$1 AND folder='trash' RETURNING id",[key]);
    if(!result.rowCount)return fail(res,404,"No trashed messages were found in this conversation.");
    await pool.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,'ADMIN_MAILBOX_THREAD_DELETED',$2)",[req.user.id,"Permanently deleted "+result.rowCount+" trashed message(s) from conversation "+key.slice(0,24)+"."]);
    res.json({ok:true,deleted:result.rowCount});
  }));
  return router;
};
