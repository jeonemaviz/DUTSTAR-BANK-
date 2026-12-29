"use strict";

const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const { translateTransferNotification } = require("./email-localization");
const { sendAdminPush, ensureSchema: ensurePushSchema, ensureCustomerSchema, startCustomerNotificationDispatcher, vapidConfig } = require("./lib/admin-push");

module.exports = function createDutstarBackend(deps) {
  const router = express.Router();
  const pool = deps.pool;
  startCustomerNotificationDispatcher(pool);
  const current = deps.current;
  const admin = deps.admin;
  const superAdmin = deps.superAdmin;
  const currencies = deps.currencies || ["USD", "EUR", "GBP"];
  const internationalStatusSchemaReady = pool.query("ALTER TABLE public.international_transfer_requests ALTER COLUMN status SET DEFAULT 'completed'").then(() => pool.query("ALTER TABLE public.international_transfer_requests DROP CONSTRAINT IF EXISTS international_transfer_requests_status_check")).then(() => pool.query("ALTER TABLE public.international_transfer_requests ADD CONSTRAINT international_transfer_requests_status_check CHECK (status IN ('completed','pending_review','quoted','approved','rejected','cancelled'))")).then(() => pool.query("ALTER TABLE public.international_transfer_requests DROP CONSTRAINT IF EXISTS international_transfer_requests_destination_currency_check")).then(() => pool.query("ALTER TABLE public.vault_preferences ADD COLUMN IF NOT EXISTS transfer_email_status text NOT NULL DEFAULT 'completed'")).then(() => pool.query("ALTER TABLE public.vault_preferences ADD COLUMN IF NOT EXISTS transfer_email_subject text")).then(() => pool.query("ALTER TABLE public.vault_preferences ADD COLUMN IF NOT EXISTS transfer_email_message text")).then(() => pool.query("ALTER TABLE public.international_transfer_requests ADD COLUMN IF NOT EXISTS recipient_email text")).then(() => pool.query("ALTER TABLE public.international_transfer_requests ADD COLUMN IF NOT EXISTS recipient_notification_status text NOT NULL DEFAULT 'not_requested'")).catch(error => { console.error("International transfer schema update failed:", error.message); throw error; });

  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => { const map = { CUSTOMER_NOT_FOUND:[404,"Customer account number not found. Select an active customer from the suggestions and check the number."], CUSTOMER_INACTIVE:[409,"This customer account is inactive. Activate the account before posting an adjustment."], WALLET_NOT_FOUND:[404,"Wallet not found."], INSUFFICIENT_BALANCE:[400,"Insufficient available balance."],SYSTEM_LEDGER_UNAVAILABLE:[503,"This currency wallet is temporarily unavailable. No debit was made."], REQUEST_NOT_PENDING:[409,"This request is no longer pending."], VAULT_LOCKED:[423,"Unlock your Private Vault before transferring."], PIN_REQUIRED:[428,"Enter your four-digit transaction PIN."], PIN_INVALID:[401,"The transaction PIN is incorrect."],PIN_NOT_CONFIGURED:[409,"Set up a transaction PIN in your Private Vault before transferring."], RECIPIENT_EMAIL_MODE_REQUIRED:[403,"Recipient email notifications require an active Vault Mode 3 or Mode 4."], SENDER_NAME_MODE_REQUIRED:[403,"Custom sender names require an active Vault Mode 2, 3 or 4."], ORIGINAL_NOT_REVERSIBLE:[409,"This transaction cannot be reversed."], RECIPIENT_FUNDS_CHANGED:[409,"The recipient wallet no longer has enough balance to reverse this transfer."] }; if (map[e.message]) return fail(res,map[e.message][0],map[e.message][1]); next(e); });
  const money = cents => (Number(cents || 0) / 100).toFixed(2);
  const toCents = value => Math.round(Number(value) * 100);
  const validAmount = value => Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 1000000000;
  const reference = () => "DST" + Date.now().toString(36).toUpperCase() + crypto.randomBytes(5).toString("hex").toUpperCase();
  const clean = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
  const fail = (res, status, error) => res.status(status).json({ error });
  const audit = async (db, actor, action, details) => {
    await db.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,$2,$3)", [actor || null, action, clean(details, 500)]);
  };
  const tx = async fn => {
    const client = await pool.connect();
    try { await client.query("BEGIN"); const value = await fn(client); await client.query("COMMIT"); return value; }
    catch (e) { await client.query("ROLLBACK"); throw e; }
    finally { client.release(); }
  };
  const getWallet = async (db, userId, currency, lock) => {
    const q = "SELECT w.*,COALESCE(c.transfer_enabled,true) AS transfer_enabled,COALESCE(c.withdrawal_enabled,false) AS withdrawal_enabled FROM public.wallets w LEFT JOIN public.wallet_controls c ON c.wallet_id=w.id WHERE w.user_id=$1 AND w.currency=$2" + (lock ? " FOR UPDATE OF w" : "");
    return (await db.query(q, [userId, currency])).rows[0] || null;
  };
  const addPosting = async (db, transactionId, walletId, systemWalletId, direction, amount) => {
    await db.query("INSERT INTO public.ledger_postings(transaction_id,wallet_id,system_wallet_id,direction,amount_cents) VALUES($1,$2,$3,$4,$5)", [transactionId, walletId, systemWalletId, direction, amount]);
  };
  const activeRestriction = async (db, userId, type) => {
    const r = await db.query("SELECT id,reason FROM public.admin_restrictions WHERE user_id=$1 AND active=true AND restriction_type=$2 LIMIT 1", [userId, type]);
    return r.rows[0] || null;
  };
  const txRow = "SELECT t.*,fu.name AS from_name,fu.email AS from_email,fu.account_no AS from_account_no,tu.name AS to_name,tu.email AS to_email,tu.account_no AS to_account_no FROM public.transactions t LEFT JOIN public.users fu ON fu.id=t.from_user_id LEFT JOIN public.users tu ON tu.id=t.to_user_id";
  const formatTx = row => Object.assign({}, row, { amount: money(row.amount_cents) });
  const escapeHtml = value => String(value??"").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));

  const ensureWalletAccountNumbers = async () => {
    await pool.query("ALTER TABLE public.wallets ADD COLUMN IF NOT EXISTS account_no text");
    await pool.query("UPDATE public.wallets SET account_no = 'DW-' || lpad(id::text,10,'0') WHERE account_no IS NULL OR account_no !~ '^DW-[0-9]{10}$'");
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS wallets_account_no_uq ON public.wallets(account_no)");
    await pool.query("ALTER TABLE public.wallets ADD COLUMN IF NOT EXISTS card_number text");
    await pool.query("UPDATE public.wallets SET card_number = lpad((floor(random()*9000000000000000)+1000000000000000)::bigint::text,16,'0') WHERE card_number IS NULL OR length(card_number) <> 16 OR card_number ~ '[^0-9]'");
  };

  router.get("/dashboard", current, wrap(async (req, res) => {
    await ensureWalletAccountNumbers();
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_avatar_key text");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_photo_data text");
    const [wallets, transactions, profile] = await Promise.all([
      pool.query("SELECT w.id,w.account_no,w.currency,w.balance_cents,w.status,w.daily_limit_cents,w.monthly_limit_cents,COALESCE(c.transfer_enabled,true) AS transfer_enabled FROM public.wallets w LEFT JOIN public.wallet_controls c ON c.wallet_id=w.id WHERE w.user_id=$1 ORDER BY w.currency", [req.user.id]),
      pool.query(txRow + " WHERE t.from_user_id=$1 OR t.to_user_id=$1 ORDER BY t.id DESC LIMIT 20", [req.user.id]),
      pool.query("SELECT phone,city,state,country,occupation,profile_avatar_key,profile_photo_data FROM public.customer_profiles WHERE user_id=$1", [req.user.id])
    ]);
    res.json({
      user: { id:req.user.id,name:req.user.name,email:req.user.email,role:req.user.role,status:req.user.status,accountNo:req.user.account_no,profileAvatarKey:profile.rows[0]?.profile_avatar_key||"default",profilePhotoData:profile.rows[0]?.profile_photo_data||null },
      wallets: wallets.rows.map(w => Object.assign({}, w, { balance:money(w.balance_cents), dailyLimit:w.daily_limit_cents == null ? null : money(w.daily_limit_cents), monthlyLimit:w.monthly_limit_cents == null ? null : money(w.monthly_limit_cents) })),
      transactions: transactions.rows.map(formatTx),
      profile: profile.rows[0] || {}
    });
  }));

  router.get("/notifications", current, wrap(async (req,res) => {
    const [items,unread,prefs] = await Promise.all([
      pool.query("SELECT id,category,title,body,data,read_at,created_at FROM public.user_notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",[req.user.id]),
      pool.query("SELECT count(*)::int AS count FROM public.user_notifications WHERE user_id=$1 AND read_at IS NULL",[req.user.id]),
      pool.query("SELECT preferences FROM public.user_notification_preferences WHERE user_id=$1",[req.user.id])
    ]);
    res.json({notifications:items.rows,unreadCount:unread.rows[0]?.count||0,preferences:prefs.rows[0]?.preferences||{transactions:true,wallets:true,security:true,account:true,announcements:true}});
  }));
  router.put("/notifications/preferences", current, wrap(async(req,res)=>{
    const allowed=["transactions","wallets","security","account","announcements","pushEnabled","push_transactions","push_wallets","push_security","push_account","push_announcements"], input=req.body.preferences||{};
    const preferences={};
    for(const key of allowed) preferences[key]=typeof input[key]==="boolean"?input[key]:(key==="pushEnabled"?false:true);
    await pool.query("INSERT INTO public.user_notification_preferences(user_id,preferences,updated_at) VALUES($1,$2::jsonb,now()) ON CONFLICT(user_id) DO UPDATE SET preferences=EXCLUDED.preferences,updated_at=now()",[req.user.id,JSON.stringify(preferences)]);
    res.json({ok:true,preferences});
  }));
  router.post("/notifications/read-all", current, wrap(async(req,res)=>{
    await pool.query("UPDATE public.user_notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL",[req.user.id]);
    res.json({ok:true});
  }));
  router.delete("/notifications", current, wrap(async(req,res)=>{
    const result=await pool.query("DELETE FROM public.user_notifications WHERE user_id=$1",[req.user.id]);
    res.json({ok:true,deletedCount:result.rowCount||0});
  }));
  router.delete("/notifications/:id", current, wrap(async(req,res)=>{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<=0)return fail(res,400,"Invalid notification.");
    const result=await pool.query("DELETE FROM public.user_notifications WHERE id=$1 AND user_id=$2",[id,req.user.id]);
    if(!result.rowCount)return fail(res,404,"Notification not found.");
    res.json({ok:true});
  }));
  router.post("/notifications/:id/read", current, wrap(async(req,res)=>{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<=0)return fail(res,400,"Invalid notification.");
    await pool.query("UPDATE public.user_notifications SET read_at=COALESCE(read_at,now()) WHERE id=$1 AND user_id=$2",[id,req.user.id]);
    res.json({ok:true});
  }));

  router.get("/profile", current, wrap(async (req, res) => {
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_photo_data text");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_avatar_key text");
    const r = await pool.query("SELECT u.name,u.email,u.account_no,u.created_at,p.phone,p.date_of_birth,p.address_line,p.city,p.state,p.country,p.postal_code,p.occupation,p.username,p.profile_photo_data,p.profile_avatar_key FROM public.users u LEFT JOIN public.customer_profiles p ON p.user_id=u.id WHERE u.id=$1", [req.user.id]);
    res.json(r.rows[0]);
  }));

  router.put("/profile/username", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.usernameSetup)return fail(res,403,"Username self-service setup is disabled by the administrator.");
    const username=clean(req.body.username,24).toLowerCase();
    if(!/^[a-z0-9_]{6,12}$/.test(username)) return fail(res,400,"Username must be 6–12 characters and use only letters, numbers and underscores.");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS username text");
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS customer_profiles_username_lower_uq ON public.customer_profiles (lower(username))");
    const existing=await pool.query("SELECT username FROM public.customer_profiles WHERE user_id=$1",[req.user.id]);
    if(existing.rows[0]?.username) return fail(res,409,"Your username is already set and cannot be changed here.");
    const duplicate=await pool.query("SELECT 1 FROM public.customer_profiles WHERE lower(username)=$1 AND user_id<>$2 LIMIT 1",[username,req.user.id]);
    if(duplicate.rowCount) return fail(res,409,"That username is already in use. Choose another.");
    try {
      const saved=await pool.query("INSERT INTO public.customer_profiles(user_id,username,updated_at) VALUES($1,$2,now()) ON CONFLICT(user_id) DO UPDATE SET username=EXCLUDED.username,updated_at=now() WHERE public.customer_profiles.username IS NULL RETURNING username",[req.user.id,username]);
      if(!saved.rowCount) return fail(res,409,"Your username is already set and cannot be changed here.");
    } catch(error) {
      if(error.code==="23505") return fail(res,409,"That username is already in use. Choose another.");
      throw error;
    }
    await audit(pool,req.user.id,"CUSTOMER_USERNAME_SET","Customer set their username from profile settings.");
    res.json({ok:true,username,message:"Username saved. You can now sign in with your username and password."});
  }));
  router.put("/profile/photo", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.profileEdits||!p.permissions.profilePhoto)return fail(res,403,"Profile photo changes are disabled by the administrator.");
    const photo=typeof req.body.photo==="string"?req.body.photo:"";
    if(photo.length>1400000||!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(photo))return fail(res,400,"Choose a valid JPG, PNG or WebP image under 1 MB.");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_photo_data text");
    await pool.query("INSERT INTO public.customer_profiles(user_id,profile_photo_data,updated_at) VALUES($1,$2,now()) ON CONFLICT(user_id) DO UPDATE SET profile_photo_data=EXCLUDED.profile_photo_data,updated_at=now()",[req.user.id,photo]);
    await audit(pool,req.user.id,"CUSTOMER_PROFILE_PHOTO_UPDATED","Customer updated own profile photo.");
    res.json({ok:true,message:"Profile photo updated."});
  }));

  router.put("/profile/avatar", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.profileEdits||!p.permissions.profilePhoto)return fail(res,403,"Profile avatar changes are disabled by the administrator.");
    const avatar=String(req.body.avatar||"");
    const allowed=new Set(["default","person","person2","person3","professional","star","shield","globe","leaf","crown","bolt","moon"]);
    if(!allowed.has(avatar))return fail(res,400,"Choose an avatar from the available gallery.");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_avatar_key text");
    await pool.query("INSERT INTO public.customer_profiles(user_id,profile_avatar_key,profile_photo_data,updated_at) VALUES($1,$2,NULL,now()) ON CONFLICT(user_id) DO UPDATE SET profile_avatar_key=EXCLUDED.profile_avatar_key,profile_photo_data=NULL,updated_at=now()",[req.user.id,avatar]);
    await audit(pool,req.user.id,"CUSTOMER_PROFILE_AVATAR_UPDATED","Customer selected a profile avatar.");
    res.json({ok:true,message:"Profile avatar saved."});
  }));

router.put("/profile", current, wrap(async (req, res) => {
    await ensureAdminSettingsSchema();const policyRow=(await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];const policy=mergeAdminSettings(policyRow&&policyRow.settings);if(!policy.permissions.customerSelfService||!policy.permissions.profileEdits)return fail(res,403,"Customer profile self-service editing is disabled. Contact an administrator.");
    const fields={phone:policy.profile.editPhone?clean(req.body.phone,30):undefined,date_of_birth:policy.profile.editDateOfBirth?(req.body.dateOfBirth||null):undefined,address_line:policy.profile.editAddress?clean(req.body.addressLine,160):undefined,city:policy.profile.editAddress?clean(req.body.city,80):undefined,state:policy.profile.editAddress?clean(req.body.state,80):undefined,country:policy.profile.editCountry?clean(req.body.country||"Nigeria",80):undefined,postal_code:policy.profile.editAddress?clean(req.body.postalCode,20):undefined,occupation:policy.profile.editOccupation?clean(req.body.occupation,100):undefined};
    if(fields.date_of_birth&&!/^\d{4}-\d{2}-\d{2}$/.test(fields.date_of_birth))return fail(res,400,"Date of birth must use YYYY-MM-DD.");
    await tx(async db=>{
      const existing=(await db.query("SELECT phone,date_of_birth,address_line,city,state,country,postal_code,occupation FROM public.customer_profiles WHERE user_id=$1",[req.user.id])).rows[0]||{};for(const key of Object.keys(fields))if(fields[key]===undefined)fields[key]=existing[key]??null;await db.query("INSERT INTO public.customer_profiles(user_id,phone,date_of_birth,address_line,city,state,country,postal_code,occupation,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()) ON CONFLICT(user_id) DO UPDATE SET phone=EXCLUDED.phone,date_of_birth=EXCLUDED.date_of_birth,address_line=EXCLUDED.address_line,city=EXCLUDED.city,state=EXCLUDED.state,country=EXCLUDED.country,postal_code=EXCLUDED.postal_code,occupation=EXCLUDED.occupation,updated_at=now()",[req.user.id,fields.phone,fields.date_of_birth,fields.address_line,fields.city,fields.state,fields.country,fields.postal_code,fields.occupation]);
      await audit(db,req.user.id,"CUSTOMER_PROFILE_UPDATED","Customer updated contact details; full name is administrator-managed.");
      await db.query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"account","Profile updated","Your customer profile details were successfully updated.","{}"]);
    });
    res.json({ok:true,message:"Profile details saved. Full name changes require administrator assistance."});
  }));

  router.post("/transfer", current, wrap(async (req, res) => {
    const account = clean(req.body.accountNo, 24).toUpperCase();
    const currency = clean(req.body.currency, 3).toUpperCase();
    const amount = req.body.amount;
    const description = clean(req.body.description, 120);
    if (!/^DS[0-9]{10}$/.test(account) || !currencies.includes(currency) || !validAmount(amount)) return fail(res, 400, "Enter a valid recipient account, currency and amount.");
    const value = toCents(amount);
    const ref = reference();
    try {
      await tx(async db => {
        const restrictions = await activeRestriction(db, req.user.id, "transfers");
        if (restrictions) throw new Error("TRANSFER_RESTRICTED");
        const recipient = (await db.query("SELECT id,account_no,status FROM public.users WHERE account_no=$1", [account])).rows[0];
        if (!recipient || recipient.status !== "active") throw new Error("RECIPIENT_UNAVAILABLE");
        if (recipient.id === req.user.id) throw new Error("SELF_TRANSFER");
        const ids = [req.user.id, recipient.id].sort((a,b) => Number(a)-Number(b));
        await db.query("SELECT id FROM public.users WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE", [ids]);
        const source = await getWallet(db, req.user.id, currency, true);
        const target = await getWallet(db, recipient.id, currency, true);
        if (!source || !target || source.status !== "active" || target.status !== "active" || !source.transfer_enabled) throw new Error("SOURCE_WALLET_DISABLED");
        const vaultPrefs = (await db.query("SELECT require_vault_for_transfer FROM public.vault_preferences WHERE user_id=$1",[req.user.id])).rows[0];
        if (vaultPrefs && vaultPrefs.require_vault_for_transfer && (!req.session.vaultUnlockedAt || (Date.now()-req.session.vaultUnlockedAt > 10*60*1000 && !(req.session.vaultRememberUntil && Date.now() <= req.session.vaultRememberUntil)))) throw new Error("VAULT_LOCKED");
        const credentials = (await db.query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
        if (!credentials || !credentials.transaction_pin_hash) throw new Error("PIN_NOT_CONFIGURED");
        const pin = String(req.body.transactionPin || "");
        if (!/^[0-9]{4}$/.test(pin)) throw new Error("PIN_REQUIRED");
        if (!(await bcrypt.compare(pin,credentials.transaction_pin_hash))) throw new Error("PIN_INVALID");
        if (source.balance_cents < value) throw new Error("INSUFFICIENT_BALANCE");
        const daily = (await db.query("SELECT COALESCE(SUM(amount_cents),0) AS total FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type='internal_transfer' AND created_at >= date_trunc('day',now())", [req.user.id,currency])).rows[0].total;
        if (source.daily_limit_cents != null && Number(daily) + value > Number(source.daily_limit_cents)) throw new Error("DAILY_LIMIT");
        const monthly = (await db.query("SELECT COALESCE(SUM(amount_cents),0) AS total FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type='internal_transfer' AND created_at >= date_trunc('month',now())", [req.user.id,currency])).rows[0].total;
        if (source.monthly_limit_cents != null && Number(monthly) + value > Number(source.monthly_limit_cents)) throw new Error("MONTHLY_LIMIT");
        const debit = await db.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2 AND balance_cents >= $1", [value,source.id]);
        if (debit.rowCount !== 1) throw new Error("INSUFFICIENT_BALANCE");
        await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2", [value,target.id]);
        const inserted = await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,$3,$4,$5,'internal_transfer','completed',$6,$2,$7) RETURNING id", [ref,req.user.id,recipient.id,currency,value,description || "Internal DUTSTAR ledger transfer",JSON.stringify({channel:"internal_ledger",settlement:"none"})]);
        await addPosting(db,inserted.rows[0].id,source.id,null,"debit",value);
        await addPosting(db,inserted.rows[0].id,target.id,null,"credit",value);
        await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,'Internal ledger transfer posted')", [inserted.rows[0].id,req.user.id]);
        await audit(db,req.user.id,"INTERNAL_TRANSFER_POSTED",currency+" "+money(value)+" to "+account+" ref "+ref);
      });
      res.json({ ok:true, message:"Transfer recorded in your DUTSTAR account.", reference:ref, settlement:"internal_only" });
    } catch (e) {
      const errors = {TRANSFER_RESTRICTED:[403,"Transfers are restricted on this account."],RECIPIENT_UNAVAILABLE:[404,"Recipient account was not found or is inactive."],SELF_TRANSFER:[400,"You cannot transfer to your own account."],SOURCE_WALLET_DISABLED:[403,"This wallet is frozen or transfers are disabled."],INSUFFICIENT_BALANCE:[400,"Insufficient available balance."],DAILY_LIMIT:[400,"This transfer exceeds your configured daily wallet limit."],MONTHLY_LIMIT:[400,"This transfer exceeds your configured monthly wallet limit."],VAULT_LOCKED:[423,"Unlock your Private Vault before transferring."],PIN_REQUIRED:[428,"Enter your four-digit transaction PIN."],PIN_INVALID:[401,"The transaction PIN is incorrect."]};
      if (errors[e.message]) return fail(res,errors[e.message][0],errors[e.message][1]);
      throw e;
    }
  }));

  router.post("/bill-payments", current, wrap(async (req,res) => {
    const category=clean(req.body.category,30),currency=clean(req.body.currency,3).toUpperCase(),provider=clean(req.body.provider,100),customerReference=clean(req.body.customerReference,100),phone=clean(req.body.phone,24),amount=req.body.amount,pin=String(req.body.transactionPin||"");
    if(!["Electricity","Water","Waste","Internet","TV / Cable"].includes(category)||!currencies.includes(currency)||provider.length<2||customerReference.length<2||!validAmount(amount)||!/^\d{4}$/.test(pin))return fail(res,400,"Enter a valid bill category, provider, customer reference, amount and four-digit PIN.");
    const value=toCents(amount),ref=reference();
    try{
      await tx(async db=>{
        const restriction=await activeRestriction(db,req.user.id,"wallet_access");
        if(restriction)throw new Error("WALLET_RESTRICTED");
        const source=await getWallet(db,req.user.id,currency,true);
        if(!source||source.status!=="active"||!source.transfer_enabled)throw new Error("SOURCE_WALLET_DISABLED");
        const credentials=(await db.query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
        if(!credentials||!credentials.transaction_pin_hash)throw new Error("PIN_NOT_CONFIGURED");
        if(!(await bcrypt.compare(pin,credentials.transaction_pin_hash)))throw new Error("PIN_INVALID");
        if(Number(source.balance_cents)<value)throw new Error("INSUFFICIENT_BALANCE");
        const system=(await db.query("SELECT * FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[currency])).rows[0];
        if(!system)throw new Error("SYSTEM_WALLET_UNAVAILABLE");
        const daily=(await db.query("SELECT COALESCE(SUM(amount_cents),0) AS total FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type IN ('internal_transfer','bill_payment') AND created_at>=date_trunc('day',now())",[req.user.id,currency])).rows[0].total;
        if(source.daily_limit_cents!=null&&Number(daily)+value>Number(source.daily_limit_cents))throw new Error("DAILY_LIMIT");
        const monthly=(await db.query("SELECT COALESCE(SUM(amount_cents),0) AS total FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type IN ('internal_transfer','bill_payment') AND created_at>=date_trunc('month',now())",[req.user.id,currency])).rows[0].total;
        if(source.monthly_limit_cents!=null&&Number(monthly)+value>Number(source.monthly_limit_cents))throw new Error("MONTHLY_LIMIT");
        const debit=await db.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2 AND balance_cents>=$1",[value,source.id]);
        if(debit.rowCount!==1)throw new Error("INSUFFICIENT_BALANCE");
        await db.query("UPDATE public.system_wallets SET balance_cents=balance_cents+$1 WHERE id=$2",[value,system.id]);
        const description="Sandbox bill payment · "+category+" · "+provider+" · "+customerReference;
        const metadata={channel:"internal_ledger_sandbox",settlement:"none",external_settlement:false,bill:{category,provider,customer_reference:customerReference,phone:phone||null}};
        const inserted=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,NULL,$3,$4,'bill_payment','completed',$5,$2,$6) RETURNING id",[ref,req.user.id,currency,value,description,JSON.stringify(metadata)])).rows[0];
        await addPosting(db,inserted.id,source.id,null,"debit",value);
        await addPosting(db,inserted.id,null,system.id,"credit",value);
        await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,'Bill-payment sandbox ledger entry recorded; no external biller contacted or paid.')",[inserted.id,req.user.id]);
        await audit(db,req.user.id,"BILL_PAYMENT_SANDBOX_POSTED",currency+" "+money(value)+" "+category+" "+provider+" ref "+ref+"; external settlement=false.");
        await db.query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"transaction","Bill-payment record created","Your "+category+" payment record was created in DUTSTAR. The service provider has not been paid.",JSON.stringify({reference:ref,amount:money(value),currency})]);
      });
      res.status(201).json({ok:true,reference:ref,status:"completed",settlement:"internal_only",message:"Bill payment record created in DUTSTAR. The service provider has not been paid and the service account has not been credited."});
    }catch(e){
      const errors={WALLET_RESTRICTED:[403,"Wallet access is restricted on this account."],SOURCE_WALLET_DISABLED:[403,"The selected wallet is disabled or unavailable."],PIN_NOT_CONFIGURED:[428,"Set up your transaction PIN in Dashboard Settings before paying bills."],PIN_INVALID:[401,"The transaction PIN is incorrect."],INSUFFICIENT_BALANCE:[400,"Insufficient available balance."],SYSTEM_WALLET_UNAVAILABLE:[503,"The internal ledger wallet for this currency is unavailable."],DAILY_LIMIT:[400,"This payment exceeds your configured daily wallet limit."],MONTHLY_LIMIT:[400,"This payment exceeds your configured monthly wallet limit."]};
      if(errors[e.message])return fail(res,errors[e.message][0],errors[e.message][1]);
      throw e;
    }
  }));

  router.get("/transactions", current, wrap(async (req, res) => {
    const r = await pool.query(txRow + " WHERE t.from_user_id=$1 OR t.to_user_id=$1 ORDER BY t.id DESC LIMIT 250", [req.user.id]);
    res.json(r.rows.map(formatTx));
  }));

  router.get("/transactions/:id", current, wrap(async (req, res) => {
    const r = await pool.query(txRow + " WHERE t.id=$1 AND (t.from_user_id=$2 OR t.to_user_id=$2)", [Number(req.params.id),req.user.id]);
    if (!r.rows[0]) return fail(res,404,"Transaction not found.");
    const notes = await pool.query("SELECT note,updated_at FROM public.transaction_notes WHERE transaction_id=$1 AND user_id=$2", [Number(req.params.id),req.user.id]);
    const international = r.rows[0].type === "international_transfer" ? await pool.query("SELECT source_currency,source_amount_cents,destination_currency,beneficiary_name,beneficiary_country,beneficiary_bank,beneficiary_account,swift_bic,iban,purpose,quoted_rate,recipient_amount_cents,status,recipient_email FROM public.international_transfer_requests WHERE reference=$1 AND user_id=$2",[r.rows[0].reference,req.user.id]) : {rows:[]};
    const transfer=international.rows[0]||null;
    res.json({ transaction:formatTx(r.rows[0]), note:notes.rows[0] || null, internationalTransfer:transfer ? {...transfer,source_amount:money(transfer.source_amount_cents),recipient_amount:transfer.recipient_amount_cents==null?null:money(transfer.recipient_amount_cents)} : null });
  }));

  router.put("/transactions/:id/note", current, wrap(async (req, res) => {
    const id = Number(req.params.id);
    const note = clean(req.body.note,500);
    const own = await pool.query("SELECT id FROM public.transactions WHERE id=$1 AND (from_user_id=$2 OR to_user_id=$2)",[id,req.user.id]);
    if (!own.rowCount) return fail(res,404,"Transaction not found.");
    if (!note) await pool.query("DELETE FROM public.transaction_notes WHERE transaction_id=$1 AND user_id=$2",[id,req.user.id]);
    else await pool.query("INSERT INTO public.transaction_notes(user_id,transaction_id,note) VALUES($1,$2,$3) ON CONFLICT(user_id,transaction_id) DO UPDATE SET note=EXCLUDED.note,updated_at=now()",[req.user.id,id,note]);
    res.json({ok:true});
  }));

  router.get("/vault/status", current, wrap(async (req,res) => {
    const row=(await pool.query("SELECT (passcode_hash IS NOT NULL) AS passcode_configured,locked_until FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0]||{};
    const now=Date.now(),rememberUntil=Number(req.session.vaultRememberUntil||0),sessionExpiresAt=Number(req.session.vaultUnlockedAt||0)+10*60*1000,remembered=!!req.session.vaultUnlockedAt&&rememberUntil>now,unlocked=!!req.session.vaultUnlockedAt&&(now<=sessionExpiresAt||remembered);if(!unlocked){delete req.session.vaultUnlockedAt;delete req.session.vaultRememberUntil}res.json({passcodeConfigured:!!row.passcode_configured,lockedUntil:row.locked_until||null,unlocked,remembered,sessionExpiresAt:remembered?rememberUntil:sessionExpiresAt,rememberUntil:remembered?rememberUntil:null});
  }));

  router.get("/vault", current, wrap(async (req, res) => {
    const vaultSessionValid=!!req.session.vaultUnlockedAt&&(Date.now()-req.session.vaultUnlockedAt<=10*60*1000||(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil)); if(!vaultSessionValid){delete req.session.vaultUnlockedAt;delete req.session.vaultRememberUntil;return fail(res,423,"Unlock your Private Vault to continue.");}
    const [wallets, credential, prefs, restrictions] = await Promise.all([
      pool.query("SELECT w.id,w.currency,w.balance_cents,w.status,COALESCE(c.transfer_enabled,true) AS transfer_enabled FROM public.wallets w LEFT JOIN public.wallet_controls c ON c.wallet_id=w.id WHERE w.user_id=$1 ORDER BY w.currency",[req.user.id]),
      pool.query("SELECT (passcode_hash IS NOT NULL) AS passcode_configured,(transaction_pin_hash IS NOT NULL) AS transaction_pin_configured,locked_until FROM public.vault_credentials WHERE user_id=$1",[req.user.id]),
      pool.query("SELECT email_alerts,receipt_emails,require_vault_for_transfer,transfer_email_status,transfer_email_subject,transfer_email_message FROM public.vault_preferences WHERE user_id=$1",[req.user.id]),
      pool.query("SELECT restriction_type,reason FROM public.admin_restrictions WHERE user_id=$1 AND active=true AND restriction_type IN ('vault_access','wallet_access')",[req.user.id])
    ]);
    res.json({accountNo:req.user.account_no,name:req.user.name,email:req.user.email,wallets:wallets.rows.map(w=>Object.assign({},w,{balance:money(w.balance_cents)})),security:credential.rows[0] || {passcode_configured:false,transaction_pin_configured:false},preferences:prefs.rows[0] || {email_alerts:true,receipt_emails:true,require_vault_for_transfer:false,transfer_email_status:"completed"},restrictions:restrictions.rows,sessionUnlocked:!!req.session.vaultUnlockedAt,note:"Private Vault controls protect your DUTSTAR account activity. They do not hold funds at a bank or initiate external payments."});
  }));

  router.post("/vault/passcode/setup", current, wrap(async (req,res) => {
    const code = String(req.body.passcode || "");
    if (!/^[0-9]{6}$/.test(code)) return fail(res,400,"Vault passcode must contain exactly six digits.");
    const existing=(await pool.query("SELECT passcode_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
    if (existing && existing.passcode_hash && (!req.session.vaultUnlockedAt || (Date.now()-req.session.vaultUnlockedAt>10*60*1000 && !(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil)))) return fail(res,423,"Unlock the Vault before changing its passcode.");
    if (await activeRestriction(pool,req.user.id,"vault_access")) return fail(res,403,"Vault access is restricted. Contact support.");
    const hash = await bcrypt.hash(code,12);
    await pool.query("INSERT INTO public.vault_credentials(user_id,passcode_hash) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET passcode_hash=EXCLUDED.passcode_hash,failed_attempts=0,locked_until=NULL,updated_at=now()",[req.user.id,hash]);
    await audit(pool,req.user.id,"VAULT_PASSCODE_SET","Customer configured vault passcode.");
    res.json({ok:true});
  }));

  router.post("/vault/unlock", current, wrap(async (req,res) => {
    if (await activeRestriction(pool,req.user.id,"vault_access")) return fail(res,403,"Vault access is restricted. Contact support.");
    const row = (await pool.query("SELECT * FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
    if (!row || !row.passcode_hash) return fail(res,409,"Set up your six-digit Vault passcode first.");
    if (row.locked_until && new Date(row.locked_until) > new Date()) return fail(res,423,"Vault is temporarily locked. Try again later.");
    const ok = await bcrypt.compare(String(req.body.passcode || ""),row.passcode_hash);
    if (!ok) {
      const attempts = Number(row.failed_attempts || 0) + 1;
      const lock = attempts >= 5 ? new Date(Date.now()+frankfurterFallbackCacheTtlMs) : null;
      await pool.query("UPDATE public.vault_credentials SET failed_attempts=$1,locked_until=$2,updated_at=now() WHERE user_id=$3",[attempts,lock,req.user.id]);
      return fail(res,401,lock ? "Too many failed attempts. Vault locked for 15 minutes." : "Incorrect Vault passcode.");
    }
    await pool.query("UPDATE public.vault_credentials SET failed_attempts=0,locked_until=NULL,updated_at=now() WHERE user_id=$1",[req.user.id]);
    req.session.vaultUnlockedAt = Date.now();
    req.session.vaultRememberUntil = req.body.rememberDevice === true ? Date.now() + 30*24*60*60*1000 : null;
    req.session.cookie.maxAge = req.body.rememberDevice === true ? 30*24*60*60*1000 : 8*60*60*1000;
    await audit(pool,req.user.id,"VAULT_UNLOCKED","Vault session opened.");
    await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
    res.json({ok:true,remembered:req.body.rememberDevice===true,rememberUntil:req.session.vaultRememberUntil||null,expiresInMinutes:10});
  }));

  router.post("/vault/lock", current, wrap(async (req,res) => {
    delete req.session.vaultUnlockedAt; delete req.session.vaultRememberUntil;
    await audit(pool,req.user.id,"VAULT_LOCKED","Vault session closed.");
    res.json({ok:true});
  }));

  router.patch("/vault/preferences", current, wrap(async (req,res) => {
    const p = req.body || {};
    const transferEmailStatus=String(p.transferEmailStatus||"completed").toLowerCase();
    if(!["completed","pending","failed","rejected"].includes(transferEmailStatus))return fail(res,400,"Choose completed, pending, failed or rejected for the transfer email status.");
    const customSubject=p.transferEmailSubject==null?null:String(p.transferEmailSubject).trim();
    const customMessage=p.transferEmailMessage==null?null:String(p.transferEmailMessage).trim();
    if((customSubject!==null||customMessage!==null)){
      const mode=await activeVaultMode(req.user.id);
      if(!mode||![3,4].includes(Number(mode.mode)))return fail(res,403,"Custom recipient email templates require active Vault Mode 3 or Mode 4.");
      if((customSubject||"").length>160||(customMessage||"").length>1200)return fail(res,400,"Email subject is limited to 160 characters and message to 1,200 characters.");
      if(/https?:\/\/|www\.|\b(bank statement|proof of payment|funds received|settled externally)\b/i.test((customSubject||"")+" "+(customMessage||"")))return fail(res,400,"Custom text cannot include external payment links or claims of bank settlement or funds receipt.");
    }
    await pool.query("INSERT INTO public.vault_preferences(user_id,email_alerts,receipt_emails,require_vault_for_transfer,transfer_email_status,transfer_email_subject,transfer_email_message) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(user_id) DO UPDATE SET email_alerts=EXCLUDED.email_alerts,receipt_emails=EXCLUDED.receipt_emails,require_vault_for_transfer=EXCLUDED.require_vault_for_transfer,transfer_email_status=EXCLUDED.transfer_email_status,transfer_email_subject=COALESCE(EXCLUDED.transfer_email_subject,vault_preferences.transfer_email_subject),transfer_email_message=COALESCE(EXCLUDED.transfer_email_message,vault_preferences.transfer_email_message),updated_at=now()",[req.user.id,p.emailAlerts !== false,p.receiptEmails !== false,p.requireVaultForTransfer === true,transferEmailStatus,customSubject,customMessage]);
    await audit(pool,req.user.id,"VAULT_PREFERENCES_UPDATED","Customer updated Vault preferences.");
    res.json({ok:true});
  }));

  router.put("/vault/transaction-pin", current, wrap(async (req,res) => fail(res,410,"Use the email-verified security settings flow to change your transaction PIN.")));

  router.get("/wallets", current, wrap(async (req,res) => {
    await ensureWalletAccountNumbers();
    const r = await pool.query("SELECT id,account_no,card_number,currency,balance_cents,status,daily_limit_cents,monthly_limit_cents FROM public.wallets w WHERE w.user_id=$1 ORDER BY w.currency",[req.user.id]);
    res.json(r.rows.map(w=>Object.assign({},w,{balance:money(w.balance_cents),dailyLimit:w.daily_limit_cents == null ? null : money(w.daily_limit_cents),monthlyLimit:w.monthly_limit_cents == null ? null : money(w.monthly_limit_cents)})));
  }));

  router.patch("/wallets/:id/settings", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.walletPreferences)return fail(res,403,"Customer wallet preferences are disabled by the administrator.");
    const id=Number(req.params.id),active=req.body.active;
    if(!Number.isSafeInteger(id)||id<=0||typeof active!=="boolean")return fail(res,400,"Choose a valid wallet status.");
    const parseLimit=(raw,label)=>{if(raw===null||raw===undefined||raw==="")return null;if(!Number.isFinite(Number(raw))||Number(raw)<0||Number(raw)>1000000000)throw new Error("Enter a valid "+label+".");return toCents(raw)};
    let daily,monthly;try{daily=parseLimit(req.body.dailyLimit,"daily limit");monthly=parseLimit(req.body.monthlyLimit,"monthly limit")}catch(e){return fail(res,400,e.message)}
    const wallet=(await pool.query("SELECT id,currency,status FROM public.wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[id,req.user.id])).rows[0];
    if(!wallet)return fail(res,404,"Wallet not found.");if(wallet.status==="frozen"&&active)return fail(res,409,"This wallet is frozen by an administrator. Contact support to reactivate it.");
    const nextStatus=active?"active":"inactive";
    await pool.query("UPDATE public.wallets SET status=$1,daily_limit_cents=$2,monthly_limit_cents=$3,updated_at=now() WHERE id=$4 AND user_id=$5",[nextStatus,daily,monthly,id,req.user.id]);
    await audit(pool,req.user.id,"CUSTOMER_WALLET_SETTINGS_UPDATED",wallet.currency+" wallet set to "+nextStatus+"; daily limit "+(daily===null?"unlimited":money(daily))+"; monthly limit "+(monthly===null?"unlimited":money(monthly)));
    res.json({ok:true,message:"Wallet settings updated.",status:nextStatus,dailyLimit:daily===null?null:money(daily),monthlyLimit:monthly===null?null:money(monthly)});
  }));

  const adminSettingsDefaults={"push":{"enabled":true,"supportMessages":true,"supportReplies":true,"mailboxEmails":true,"systemAlerts":true},"permissions":{"customerSelfService":true,"profileEdits":true,"profilePhoto":true,"usernameSetup":true,"walletPreferences":true,"supportAccess":true,"ledgerRequests":true},"transactions":{"customerTransfers":true,"internationalTransfers":true,"billPayments":true,"withdrawals":true},"profile":{"editPhone":true,"editAddress":true,"editCountry":true,"editDateOfBirth":true,"editOccupation":true},"appearance":{"darkMode":false,"compactDisplay":true},"dashboard":{"showWalletSummary":true,"showQuickActions":true,"showRecentActivity":true,"showAccountSummary":true},"vault":{"modePurchases":true,"mode1":true,"mode2":true,"mode3":true,"mode4":true,"modeWalletControls":true,"modeTransfer":true,"modeEmailAlerts":true},"defaults":{"theme":"teal","font":"small","quickColumns":2,"recentRows":5},"vaultPricing":{"mode1":500000,"mode2":950000,"mode3":1400000,"mode4":2900000},"emailLimits":{"mode1":0,"mode2":0,"mode3":20,"mode4":50},"emailTemplates":{"transfer":{"enabled":true,"subject":"DUTSTAR transfer notification · {reference}","heading":"Transfer update","bannerTitle":"DUTSTAR BANK","bannerSubtitle":"International transfer notification","body":"Your transfer status is {{status}}.","accent":"#c8a65a","background":"#f3f6fa"},"support":{"enabled":true,"subject":"DUTSTAR BANK Support","heading":"Customer support","bannerTitle":"DUTSTAR BANK","bannerSubtitle":"Official customer support","body":"{{message}}","accent":"#c8a65a","background":"#f3f6fa"},"auth":{"enabled":true,"subject":"Your DUTSTAR BANK verification code","heading":"Verify your email","bannerTitle":"DUTSTAR BANK","bannerSubtitle":"Secure account access","body":"Use the verification code sent by our authentication provider.","accent":"#c8a65a","background":"#f3f6fa"}}};
  const ensureAdminSettingsSchema=()=>pool.query("CREATE TABLE IF NOT EXISTS public.admin_app_settings (setting_key text PRIMARY KEY, settings jsonb NOT NULL, updated_by bigint, updated_at timestamptz NOT NULL DEFAULT now())");
  const mergeAdminSettings=input=>{const out=JSON.parse(JSON.stringify(adminSettingsDefaults));if(!input||typeof input!=="object"||Array.isArray(input))return out;for(const group of ["permissions","transactions","profile","appearance","dashboard","vault","push"])if(input[group]&&typeof input[group]==="object")for(const key of Object.keys(out[group]))if(typeof input[group][key]==="boolean")out[group][key]=input[group][key];const d=input.defaults||{};if(["teal","blue","violet"].includes(d.theme))out.defaults.theme=d.theme;if(["small","medium","large"].includes(d.font))out.defaults.font=d.font;if([2,3,4].includes(Number(d.quickColumns)))out.defaults.quickColumns=Number(d.quickColumns);if([3,5,10].includes(Number(d.recentRows)))out.defaults.recentRows=Number(d.recentRows);for(let n=1;n<=4;n++){const k="mode"+n;if(Number.isSafeInteger(Number(input.vaultPricing?.[k]))&&Number(input.vaultPricing[k])>=100)out.vaultPricing[k]=Math.min(100000000,Math.round(Number(input.vaultPricing[k])));if(Number.isSafeInteger(Number(input.emailLimits?.[k]))&&Number(input.emailLimits[k])>=0)out.emailLimits[k]=Math.min(10000,Math.round(Number(input.emailLimits[k])))}for(const k of ["transfer","support","auth"]){const t=input.emailTemplates?.[k];if(!t||typeof t!=="object")continue;out.emailTemplates[k].enabled=t.enabled!==false;for(const f of ["subject","heading","bannerTitle","bannerSubtitle","body"])if(typeof t[f]==="string")out.emailTemplates[k][f]=t[f].slice(0,f==="body"?3000:240);for(const f of ["accent","background"])if(typeof t[f]==="string"&&/^#[0-9a-f]{6}$/i.test(t[f]))out.emailTemplates[k][f]=t[f]}return out};
  const readAdminSettings=async()=>{await ensureAdminSettingsSchema();const row=(await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];return mergeAdminSettings(row&&row.settings)};
  router.get("/app/defaults",current,wrap(async(req,res)=>{await ensureAdminSettingsSchema();const row=(await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];const s=mergeAdminSettings(row&&row.settings);res.json({preferences:{theme:s.defaults.theme,font:s.defaults.font,darkMode:s.appearance.darkMode,padding:s.appearance.compactDisplay?2:3,margin:s.appearance.compactDisplay?2:3,quickColumns:s.defaults.quickColumns,quickActions:["transfer","bill","savings","history"],walletStyle:"gradient",walletPosition:"top",balanceStyle:"prominent"},dashboard:s.dashboard,defaults:s.defaults})}));
  router.get("/admin/settings",current,admin,wrap(async(req,res)=>{await ensureAdminSettingsSchema();const row=(await pool.query("SELECT settings,updated_at FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];res.json({settings:mergeAdminSettings(row&&row.settings),updatedAt:row&&row.updated_at||null})}));
  router.put("/admin/settings",current,superAdmin,wrap(async(req,res)=>{await ensureAdminSettingsSchema();const settings=mergeAdminSettings(req.body.settings);await pool.query("INSERT INTO public.admin_app_settings(setting_key,settings,updated_by,updated_at) VALUES($1,$2::jsonb,$3,now()) ON CONFLICT(setting_key) DO UPDATE SET settings=EXCLUDED.settings,updated_by=EXCLUDED.updated_by,updated_at=now()",["global",JSON.stringify(settings),req.user.id]);await audit(pool,req.user.id,"ADMIN_APP_SETTINGS_UPDATED","Updated global app permissions, profile rules, appearance defaults, dashboard defaults and Vault MODE access.");res.json({ok:true,settings,updatedAt:new Date().toISOString()})}));
  router.get("/admin/overview", current, admin, wrap(async (req,res) => {
    const [users,transactions,wallets,recent,requests] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS n FROM public.users WHERE role='customer'"),
      pool.query("SELECT COUNT(*)::int AS n FROM public.transactions"),
      pool.query("SELECT currency,COALESCE(SUM(balance_cents),0) AS total FROM public.wallets GROUP BY currency ORDER BY currency"),
      pool.query(txRow+" ORDER BY t.id DESC LIMIT 20"),
      pool.query("SELECT COUNT(*)::int AS n FROM public.ledger_requests WHERE status='pending'")
    ]);
    res.json({users:users.rows[0].n,transactions:transactions.rows[0].n,pendingLedgerRequests:requests.rows[0].n,wallets:wallets.rows.map(w=>Object.assign({},w,{total:money(w.total)})),recent:recent.rows.map(formatTx)});
  }));

  router.get("/admin/users", current, admin, wrap(async (req,res) => {
    await pool.query("DELETE FROM public.customer_profiles p WHERE NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id=p.user_id)");
    const r = await pool.query("SELECT u.id,u.name,u.email,u.role,u.status,u.account_no,u.created_at,p.phone,p.city,p.state FROM public.users u LEFT JOIN public.customer_profiles p ON p.user_id=u.id ORDER BY u.id DESC LIMIT 1000");
    res.json(r.rows);
  }));

  router.get("/admin/users/:id", current, admin, wrap(async (req,res) => {
    const id = Number(req.params.id);
    const user = await pool.query("SELECT u.id,u.name,u.email,u.role,u.status,u.account_no,u.created_at,p.* FROM public.users u LEFT JOIN public.customer_profiles p ON p.user_id=u.id WHERE u.id=$1",[id]);
    if (!user.rows[0]) return fail(res,404,"Customer not found.");
    const [wallets,transactions,restrictions,mode] = await Promise.all([
      pool.query("SELECT w.id,w.currency,w.balance_cents,w.status,w.daily_limit_cents,COALESCE(c.transfer_enabled,true) AS transfer_enabled FROM public.wallets w LEFT JOIN public.wallet_controls c ON c.wallet_id=w.id WHERE w.user_id=$1",[id]),
      pool.query(txRow+" WHERE t.from_user_id=$1 OR t.to_user_id=$1 ORDER BY t.id DESC LIMIT 50",[id]),
      pool.query("SELECT * FROM public.admin_restrictions WHERE user_id=$1 ORDER BY created_at DESC",[id]),
      pool.query("SELECT mode,status,starts_at,expires_at,granted_by,grant_reason FROM public.vault_mode_subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=now() AND expires_at>now() ORDER BY created_at DESC LIMIT 5",[id])
    ]);
    res.json({user:user.rows[0],wallets:wallets.rows.map(w=>Object.assign({},w,{balance:money(w.balance_cents)})),transactions:transactions.rows.map(formatTx),restrictions:restrictions.rows,vaultModes:mode.rows});
  }));

  router.patch("/admin/users/:id/profile",current,admin,wrap(async(req,res)=>{
    const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<=0)return fail(res,400,"Invalid customer ID.");
    const name=clean(req.body.name,80),email=clean(req.body.email,254).toLowerCase();
    const fields={phone:clean(req.body.phone,30),date_of_birth:req.body.dateOfBirth||null,address_line:clean(req.body.addressLine,160),city:clean(req.body.city,80),state:clean(req.body.state,80),country:clean(req.body.country,80),postal_code:clean(req.body.postalCode,20),occupation:clean(req.body.occupation,100)};
    const username=clean(req.body.username,12).toLowerCase();
    if(name.length<2||!/^.+@.+\..+$/.test(email))return fail(res,400,"Enter a valid full name and email address.");
    if(fields.date_of_birth&&!/^\d{4}-\d{2}-\d{2}$/.test(fields.date_of_birth))return fail(res,400,"Date of birth must use YYYY-MM-DD.");
    if(username&&!/^[a-z0-9_]{6,12}$/.test(username))return fail(res,400,"Username must be 6–12 characters and use only letters, numbers and underscores.");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS username text");
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS customer_profiles_username_lower_uq ON public.customer_profiles (lower(username))");
    const target=(await pool.query("SELECT id,role,email,auth_user_id FROM public.users WHERE id=$1",[id])).rows[0];
    if(!target)return fail(res,404,"Customer not found.");
    if(target.role==="super_admin"&&req.user.role!=="super_admin")return fail(res,403,"Only the Super Admin can edit this protected account.");
    const duplicateEmail=await pool.query("SELECT 1 FROM public.users WHERE lower(email)=lower($1) AND id<>$2 LIMIT 1",[email,id]);
    if(duplicateEmail.rowCount)return fail(res,409,"That email address is already assigned to another account.");
    if(username){const duplicate=await pool.query("SELECT 1 FROM public.customer_profiles WHERE lower(username)=$1 AND user_id<>$2 LIMIT 1",[username,id]);if(duplicate.rowCount)return fail(res,409,"That username is already assigned to another account.");}
    if(target.auth_user_id&&email!==String(target.email).toLowerCase()&&!deps.supabaseAdmin&&!deps.neonAuth){
      return fail(res,503,"Email updates require an authentication administrator connection. No profile changes were saved.");
    }
    if(target.auth_user_id&&deps.neonAuth){
      if(!req.session?.neonAuthCookies?.length)return fail(res,401,"Your administrator session must be refreshed before editing customer authentication details.");
      const authData={name};
      if(email!==String(target.email).toLowerCase())authData.email=email;
      const authUpdate=await deps.neonAuth.adminUpdateUser(req.session.neonAuthCookies,{userId:target.auth_user_id,data:authData});
      if(authUpdate.error)return fail(res,400,"Neon Auth profile update failed: "+authUpdate.error.message);
    }else if(target.auth_user_id&&email!==String(target.email).toLowerCase()){
      const authUpdate=await deps.supabaseAdmin.auth.admin.updateUserById(target.auth_user_id,{email,email_confirm:true,user_metadata:{full_name:name}});
      if(authUpdate.error)return fail(res,400,"Authentication email update failed: "+authUpdate.error.message);
    }else if(target.auth_user_id&&deps.supabaseAdmin){
      const metaUpdate=await deps.supabaseAdmin.auth.admin.updateUserById(target.auth_user_id,{user_metadata:{full_name:name}});
      if(metaUpdate.error)return fail(res,400,"Authentication profile update failed: "+metaUpdate.error.message);
    }
    await tx(async db=>{
      await db.query("UPDATE public.users SET name=$1,email=$2 WHERE id=$3",[name,email,id]);
      await db.query("INSERT INTO public.customer_profiles(user_id,username,phone,date_of_birth,address_line,city,state,country,postal_code,occupation,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()) ON CONFLICT(user_id) DO UPDATE SET username=COALESCE(EXCLUDED.username,public.customer_profiles.username),phone=EXCLUDED.phone,date_of_birth=EXCLUDED.date_of_birth,address_line=EXCLUDED.address_line,city=EXCLUDED.city,state=EXCLUDED.state,country=EXCLUDED.country,postal_code=EXCLUDED.postal_code,occupation=EXCLUDED.occupation,updated_at=now()",[id,username||null,fields.phone,fields.date_of_birth,fields.address_line,fields.city,fields.state,fields.country,fields.postal_code,fields.occupation]);
      await audit(db,req.user.id,"ADMIN_CUSTOMER_PROFILE_UPDATED","Administrator updated profile details for customer "+id+".");
    });
    res.json({ok:true,message:"Customer profile details updated."});
  }));

  router.patch("/admin/users/:id/status", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), status=clean(req.body.status,20);
    if (!["active","suspended","restricted"].includes(status)) return fail(res,400,"Invalid customer status.");
    const target=(await pool.query("SELECT id,role,status,auth_user_id FROM public.users WHERE id=$1",[id])).rows[0];
    if (!target || target.role==="super_admin" || (target.role==="staff_admin" && req.user.role!=="super_admin")) return fail(res,403,"This account cannot be changed by your role.");
    if(target.auth_user_id&&deps.neonAuth&&target.status!==status){
      if(status==="suspended")await deps.neonAuth.adminBanUser(req.session.neonAuthCookies||[],{userId:target.auth_user_id,banReason:"Account suspended by DUTSTAR administrator."});
      else if(status==="active"&&target.status==="suspended")await deps.neonAuth.adminUnbanUser(req.session.neonAuthCookies||[],{userId:target.auth_user_id});
    }
    await pool.query("UPDATE public.users SET status=$1 WHERE id=$2",[status,id]);
    await audit(pool,req.user.id,"CUSTOMER_STATUS_CHANGED","User "+id+" status set to "+status);
    res.json({ok:true});
  }));

  router.patch("/admin/users/:id/role", current, superAdmin, wrap(async (req,res) => {
    const id=Number(req.params.id), role=clean(req.body.role,30);
    if (!["customer","staff_admin"].includes(role)) return fail(res,400,"Invalid role.");
    const target=(await pool.query("SELECT id,role,auth_user_id FROM public.users WHERE id=$1",[id])).rows[0];
    if (!target || target.role==="super_admin") return fail(res,403,"Protected account.");
    if(target.auth_user_id&&deps.neonAuth){
      await deps.neonAuth.adminSetUserRole(req.session.neonAuthCookies||[],{userId:target.auth_user_id,role:role==="staff_admin"?"admin":"user"});
    }
    await pool.query("UPDATE public.users SET role=$1 WHERE id=$2",[role,id]);
    await audit(pool,req.user.id,"CUSTOMER_ROLE_CHANGED","User "+id+" role set to "+role);
    res.json({ok:true});
  }));

  router.post("/admin/users/:id/funding", current, admin, wrap(async (req,res) => {
    const userId=Number(req.params.id), walletId=Number(req.body.walletId), accountNo=clean(req.body.accountNo,24).toUpperCase(), direction=clean(req.body.direction,10), description=clean(req.body.description,240), activityAt=new Date(req.body.activityAt);
    if(!Number.isSafeInteger(userId)||userId<=0||!Number.isSafeInteger(walletId)||walletId<=0||!/^DS[0-9]{10}$/.test(accountNo)||!["credit","debit"].includes(direction)||!validAmount(req.body.amount)||description.length<3||!req.body.activityAt||Number.isNaN(activityAt.getTime()))return fail(res,400,"Provide a valid wallet, credit/debit action, amount, description and activity date.");
    const value=toCents(req.body.amount), ref=reference();
    if(value<1)return fail(res,400,"Amount must be at least 0.01.");
    await tx(async db=>{
      const target=(await db.query("SELECT id,role,status,account_no FROM public.users WHERE id=$1 AND upper(btrim(account_no))=$2 FOR UPDATE",[userId,accountNo])).rows[0];
      if(!target||(target.role!=="customer"&&Number(target.id)!==Number(req.user.id)))throw new Error("CUSTOMER_NOT_FOUND");
      if(target.status!=="active")throw new Error("CUSTOMER_INACTIVE");
      const wallet=(await db.query("SELECT * FROM public.wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[walletId,userId])).rows[0];
      if(!wallet)throw new Error("WALLET_NOT_FOUND");
      const system=(await db.query("SELECT * FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[wallet.currency])).rows[0];
      if(!system)throw new Error("WALLET_NOT_FOUND");
      if(direction==="debit"&&Number(wallet.balance_cents)<value)throw new Error("INSUFFICIENT_BALANCE");
      const delta=direction==="credit"?value:-value;
      await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[delta,wallet.id]);
      await db.query("UPDATE public.system_wallets SET balance_cents=balance_cents-$1 WHERE id=$2",[delta,system.id]);
      const tr=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata,created_at) VALUES($1,$2,$3,$4,$5,$6,'completed',$7,$8,$9,$10) RETURNING id",[ref,direction==="debit"?userId:null,direction==="credit"?userId:null,wallet.currency,value,"admin_"+direction,description,req.user.id,JSON.stringify({channel:"admin_user_funding",external_settlement:false,activity_date:activityAt.toISOString(),posted_at:new Date().toISOString()}),activityAt.toISOString()])).rows[0];
      if(direction==="credit"){await addPosting(db,tr.id,null,system.id,"debit",value);await addPosting(db,tr.id,wallet.id,null,"credit",value)}else{await addPosting(db,tr.id,wallet.id,null,"debit",value);await addPosting(db,tr.id,null,system.id,"credit",value)}
      await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,$3)",[tr.id,req.user.id,"Admin "+direction+" posted. Activity date: "+activityAt.toISOString()+". "+description]);
      await audit(db,req.user.id,"ADMIN_USER_FUNDING",direction+" "+wallet.currency+" "+money(value)+" for customer "+target.account_no+" wallet "+wallet.id+"; activity date "+activityAt.toISOString()+"; "+description);
    });
    res.json({ok:true,message:"Wallet "+direction+" posted successfully.",reference:ref});
  }));

  router.patch("/admin/users/:id/profile", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), name=clean(req.body.name,80);
    if (name.length<2) return fail(res,400,"Enter a valid customer name.");
    await pool.query("UPDATE public.users SET name=$1 WHERE id=$2",[name,id]);
    await audit(pool,req.user.id,"ADMIN_PROFILE_CORRECTION","Customer "+id+" name corrected by administrator.");
    res.json({ok:true});
  }));

  router.patch("/admin/wallets/:id", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), status=clean(req.body.status,20);
    if (!["active","frozen","restricted"].includes(status)) return fail(res,400,"Invalid wallet status.");
    const r=await pool.query("UPDATE public.wallets SET status=$1,updated_at=now() WHERE id=$2 RETURNING id,user_id,currency,status",[status,id]);
    if (!r.rowCount) return fail(res,404,"Wallet not found.");
    await pool.query("INSERT INTO public.wallet_controls(wallet_id,updated_by) VALUES($1,$2) ON CONFLICT(wallet_id) DO UPDATE SET updated_by=EXCLUDED.updated_by,updated_at=now()",[id,req.user.id]);
    await audit(pool,req.user.id,"WALLET_STATUS_CHANGED","Wallet "+id+" set to "+status);
    res.json({ok:true,wallet:r.rows[0]});
  }));

  router.patch("/admin/wallets/:id/controls", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), enabled=req.body.transferEnabled;
    const raw=req.body.dailyLimit;
    if (!Number.isSafeInteger(id) || id<=0 || typeof enabled!=="boolean") return fail(res,400,"Provide valid wallet controls.");
    let limit=null;
    if (raw!==null && raw!==undefined && String(raw).trim()!=="") {
      const n=Number(raw);
      if (!Number.isFinite(n) || n<0 || n>1000000000) return fail(res,400,"Daily limit must be between zero and 1,000,000,000.");
      limit=toCents(n);
    }
    await tx(async db => {
      const wallet=(await db.query("SELECT id,user_id,currency FROM public.wallets WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if (!wallet) throw new Error("WALLET_NOT_FOUND");
      await db.query("UPDATE public.wallets SET daily_limit_cents=$1,updated_at=now() WHERE id=$2",[limit,id]);
      await db.query("INSERT INTO public.wallet_controls(wallet_id,transfer_enabled,updated_by) VALUES($1,$2,$3) ON CONFLICT(wallet_id) DO UPDATE SET transfer_enabled=EXCLUDED.transfer_enabled,updated_by=EXCLUDED.updated_by,updated_at=now()",[id,enabled,req.user.id]);
      await audit(db,req.user.id,"WALLET_CONTROLS_UPDATED","Wallet "+id+" transfer_enabled="+enabled+" daily_limit="+(limit===null?"unlimited":money(limit)));
    });
    res.json({ok:true});
  }));

  router.get("/admin/restrictions", current, admin, wrap(async (req,res) => {
    const r=await pool.query("SELECT r.*,u.name AS customer_name,u.account_no FROM public.admin_restrictions r JOIN public.users u ON u.id=r.user_id ORDER BY r.created_at DESC LIMIT 500");
    res.json(r.rows);
  }));

  router.post("/admin/restrictions", current, admin, wrap(async (req,res) => {
    const userId=Number(req.body.userId), type=clean(req.body.type,30), reason=clean(req.body.reason,300);
    if (!["transfers","wallet_access","vault_access","account_access"].includes(type) || reason.length<5) return fail(res,400,"Choose a valid restriction and provide a reason.");
    const user=(await pool.query("SELECT id,role FROM public.users WHERE id=$1",[userId])).rows[0];
    if (!user || user.role==="super_admin" || (user.role==="staff_admin" && req.user.role!=="super_admin")) return fail(res,403,"This customer cannot be restricted.");
    const r=await pool.query("INSERT INTO public.admin_restrictions(user_id,restriction_type,reason,created_by) VALUES($1,$2,$3,$4) RETURNING *",[userId,type,reason,req.user.id]);
    await audit(pool,req.user.id,"CUSTOMER_RESTRICTION_ADDED","Restriction "+type+" applied to user "+userId);
    res.status(201).json(r.rows[0]);
  }));

  router.post("/admin/restrictions/:id/remove", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id);
    const r=await pool.query("UPDATE public.admin_restrictions SET active=false,removed_by=$1,removed_at=now() WHERE id=$2 AND active=true RETURNING *",[req.user.id,id]);
    if (!r.rowCount) return fail(res,404,"Active restriction not found.");
    await audit(pool,req.user.id,"CUSTOMER_RESTRICTION_REMOVED","Restriction "+id+" removed.");
    res.json({ok:true});
  }));

  router.post("/admin/adjustment", current, admin, wrap(async (req,res) => {
    const account=clean(req.body.accountNo,24).toUpperCase(), currency=clean(req.body.currency,3).toUpperCase(), direction=clean(req.body.direction,10), reason=clean(req.body.reason,300);
    if (!currencies.includes(currency) || !validAmount(req.body.amount) || !["credit","debit"].includes(direction) || reason.length<8) return fail(res,400,"Provide a valid adjustment, amount, currency and reason (at least 8 characters).");
    const value=toCents(req.body.amount), ref=reference();
    await tx(async db => {
      const target=(await db.query("SELECT id,role,status FROM public.users WHERE upper(btrim(account_no))=$1 FOR UPDATE",[account])).rows[0];
      if (!target || (target.role!=="customer" && Number(target.id)!==Number(req.user.id))) throw new Error("CUSTOMER_NOT_FOUND");
      if (target.status!=="active") throw new Error("CUSTOMER_INACTIVE");
      const wallet=await getWallet(db,target.id,currency,true);
      const system=(await db.query("SELECT * FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[currency])).rows[0];
      if (!wallet || !system) throw new Error("WALLET_NOT_FOUND");
      if (direction==="debit" && wallet.balance_cents<value) throw new Error("INSUFFICIENT_BALANCE");
      await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[direction==="credit"?value:-value,wallet.id]);
      await db.query("UPDATE public.system_wallets SET balance_cents=balance_cents+$1 WHERE id=$2",[direction==="credit"?-value:value,system.id]);
      const tr=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,$3,$4,$5,$6,'completed',$7,$8,$9) RETURNING id",[ref,direction==="debit"?target.id:null,direction==="credit"?target.id:null,currency,value,"admin_"+direction,reason,req.user.id,JSON.stringify({channel:"admin_ledger_adjustment",external_settlement:false})])).rows[0];
      if (direction==="credit") { await addPosting(db,tr.id,null,system.id,"debit",value); await addPosting(db,tr.id,wallet.id,null,"credit",value); }
      else { await addPosting(db,tr.id,wallet.id,null,"debit",value); await addPosting(db,tr.id,null,system.id,"credit",value); }
      await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,$3)",[tr.id,req.user.id,reason]);
      await audit(db,req.user.id,"LEDGER_ADJUSTMENT",direction+" "+currency+" "+money(value)+" for "+account+"; "+reason);
    });
    res.json({ok:true,message:"Account balance adjustment recorded.",reference:ref});
  }));

  router.post("/ledger-requests", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.ledgerRequests)return fail(res,403,"Customer ledger requests are disabled by the administrator.");
    const currency=clean(req.body.currency,3).toUpperCase(), amount=req.body.amount, type=clean(req.body.type,20), description=clean(req.body.description,240);
    if (!currencies.includes(currency) || !validAmount(amount) || !["credit_review","debit_review"].includes(type)) return fail(res,400,"Enter a valid balance adjustment request.");
    const r=await pool.query("INSERT INTO public.ledger_requests(reference,user_id,currency,amount_cents,request_type,description) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[reference(),req.user.id,currency,toCents(amount),type,description]);
    await audit(pool,req.user.id,"LEDGER_REVIEW_REQUESTED",type+" "+currency+" "+money(toCents(amount)));
    res.status(201).json(r.rows[0]);
  }));

  router.get("/ledger-requests", current, wrap(async (req,res) => {
    const r=await pool.query("SELECT id,reference,currency,amount_cents,request_type,status,description,review_note,created_at,reviewed_at FROM public.ledger_requests WHERE user_id=$1 ORDER BY id DESC LIMIT 100",[req.user.id]);
    res.json(r.rows.map(x=>Object.assign({},x,{amount:money(x.amount_cents)})));
  }));

  router.get("/admin/ledger-requests", current, admin, wrap(async (req,res) => {
    const r=await pool.query("SELECT l.*,u.name AS customer_name,u.email,u.account_no FROM public.ledger_requests l JOIN public.users u ON u.id=l.user_id ORDER BY CASE WHEN l.status='pending' THEN 0 ELSE 1 END,l.id DESC LIMIT 500");
    res.json(r.rows.map(x=>Object.assign({},x,{amount:money(x.amount_cents)})));
  }));

  router.patch("/admin/ledger-requests/:id", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), decision=clean(req.body.status,20), note=clean(req.body.note,300);
    if (!["approved","rejected"].includes(decision)) return fail(res,400,"Decision must be approved or rejected.");
    await tx(async db => {
      const request=(await db.query("SELECT * FROM public.ledger_requests WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if (!request || request.status!=="pending") throw new Error("REQUEST_NOT_PENDING");
      if (decision==="approved") {
        const wallet=await getWallet(db,request.user_id,request.currency,true);
        const system=(await db.query("SELECT * FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[request.currency])).rows[0];
        if (!wallet || !system) throw new Error("WALLET_NOT_FOUND");
        const credit=request.request_type==="credit_review";
        if (!credit && wallet.balance_cents<request.amount_cents) throw new Error("INSUFFICIENT_BALANCE");
        const delta=credit?request.amount_cents:-request.amount_cents;
        await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[delta,wallet.id]);
        await db.query("UPDATE public.system_wallets SET balance_cents=balance_cents-$1 WHERE id=$2",[delta,system.id]);
        const ref=reference();
        const tr=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,$3,$4,$5,$6,'completed',$7,$8,$9) RETURNING id",[ref,credit?null:request.user_id,credit?request.user_id:null,request.currency,request.amount_cents,"admin_"+(credit?"credit":"debit"),"Approved ledger review: "+(request.description||""),req.user.id,JSON.stringify({channel:"reviewed_internal_ledger",external_settlement:false,fx_base_currency:request.usd_fx_rate==null?null:"USD",fx_rate:request.usd_fx_rate==null?null:String(request.usd_fx_rate),fx_rate_date:request.usd_fx_rate_date||null,usd_equivalent_cents:request.usd_equivalent_cents==null?null:String(request.usd_equivalent_cents)})])).rows[0];
        if (credit) { await addPosting(db,tr.id,null,system.id,"debit",request.amount_cents); await addPosting(db,tr.id,wallet.id,null,"credit",request.amount_cents); }
        else { await addPosting(db,tr.id,wallet.id,null,"debit",request.amount_cents); await addPosting(db,tr.id,null,system.id,"credit",request.amount_cents); }
        await db.query("UPDATE public.ledger_requests SET status=$1,reviewed_by=$2,review_note=$3,reviewed_at=now(),transaction_id=$4 WHERE id=$5",[decision,req.user.id,note,tr.id,id]);
      } else {
        await db.query("UPDATE public.ledger_requests SET status=$1,reviewed_by=$2,review_note=$3,reviewed_at=now() WHERE id=$4",[decision,req.user.id,note,id]);
      }
      await audit(db,req.user.id,"LEDGER_REQUEST_"+decision.toUpperCase(),"Request "+id+" reviewed: "+note);
    });
    res.json({ok:true});
  }));

  router.get("/admin/transactions", current, admin, wrap(async (req,res) => {
    const r=await pool.query(txRow+" ORDER BY t.id DESC LIMIT 500");
    res.json(r.rows.map(formatTx));
  }));

  router.patch("/admin/transactions/:id/status", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), status=clean(req.body.status,24), note=clean(req.body.note,300);
    if (!["under_review","flagged","rejected"].includes(status)) return fail(res,400,"Allowed review states are under_review, flagged or rejected. Use a reversal for completed transfers.");
    await tx(async db => {
      const item=(await db.query("SELECT id,status FROM public.transactions WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if (!item) throw new Error("TRANSACTION_NOT_FOUND");
      if (item.status==="reversed") throw new Error("ORIGINAL_NOT_REVERSIBLE");
      await db.query("UPDATE public.transactions SET status=$1,updated_at=now() WHERE id=$2",[status,id]);
      await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",[id,item.status,status,req.user.id,note]);
      await audit(db,req.user.id,"TRANSACTION_REVIEW_STATUS_CHANGED","Transaction "+id+" status "+item.status+" -> "+status+"; "+note);
    });
    res.json({ok:true});
  }));

  router.patch("/admin/transactions/:id/details", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id),description=clean(req.body.description,240),note=clean(req.body.note,300);
    if(!Number.isSafeInteger(id)||id<=0||description.length<3||note.length<8)return fail(res,400,"Provide a description and an audit reason of at least 8 characters.");
    await tx(async db=>{
      const item=(await db.query("SELECT id,description,status FROM public.transactions WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!item)throw new Error("TRANSACTION_NOT_FOUND");
      if(item.status==="reversed")throw new Error("ORIGINAL_NOT_REVERSIBLE");
      await db.query("UPDATE public.transactions SET description=$1,updated_at=now() WHERE id=$2",[description,id]);
      await audit(db,req.user.id,"TRANSACTION_DESCRIPTION_CORRECTED","Transaction "+id+" description corrected. Previous: "+String(item.description||"").slice(0,120)+"; new: "+description+"; reason: "+note);
    });
    res.json({ok:true});
  }));
  router.post("/admin/transactions/:id/reverse", current, superAdmin, wrap(async (req,res) => {
    const id=Number(req.params.id), reason=clean(req.body.reason,300);
    if (reason.length<8) return fail(res,400,"Provide a reversal reason of at least eight characters.");
    const reversalRef=reference();
    await tx(async db => {
      const original=(await db.query("SELECT * FROM public.transactions WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if (!original || original.status!=="completed" || original.reversed_transaction_id || original.type!=="internal_transfer") throw new Error("ORIGINAL_NOT_REVERSIBLE");
      const ids=[original.from_user_id,original.to_user_id].sort((a,b)=>Number(a)-Number(b));
      await db.query("SELECT id FROM public.users WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE",[ids]);
      const sender=await getWallet(db,original.from_user_id,original.currency,true);
      const receiver=await getWallet(db,original.to_user_id,original.currency,true);
      if (!sender || !receiver || Number(receiver.balance_cents)<Number(original.amount_cents)) throw new Error("RECIPIENT_FUNDS_CHANGED");
      await db.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2",[original.amount_cents,receiver.id]);
      await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[original.amount_cents,sender.id]);
      const rev=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,$3,$4,$5,'transfer_reversal','completed',$6,$7,$8) RETURNING id",[reversalRef,original.to_user_id,original.from_user_id,original.currency,original.amount_cents,reason,req.user.id,JSON.stringify({reverses:original.reference,external_settlement:false})])).rows[0];
      await addPosting(db,rev.id,receiver.id,null,"debit",original.amount_cents);
      await addPosting(db,rev.id,sender.id,null,"credit",original.amount_cents);
      await db.query("UPDATE public.transactions SET status='reversed',reversed_transaction_id=$1,updated_at=now() WHERE id=$2",[rev.id,id]);
      await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,'completed','reversed',$2,$3)",[id,req.user.id,reason]);
      await audit(db,req.user.id,"INTERNAL_TRANSFER_REVERSED","Transaction "+original.reference+" reversed as "+reversalRef+"; "+reason);
    });
    res.json({ok:true,reference:reversalRef});
  }));

  router.get("/admin/audit", current, admin, wrap(async (req,res) => {
    const r=await pool.query("SELECT a.*,u.name AS actor_name,u.email AS actor_email FROM public.audit_logs a LEFT JOIN public.users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 500");
    res.json(r.rows);
  }));

  router.get("/admin/ledger", current, admin, wrap(async (req,res) => {
    const r=await pool.query("SELECT t.reference,t.currency,t.amount_cents,t.type,t.status,t.created_at,lp.direction,lp.amount_cents AS posting_amount,w.currency AS wallet_currency,w.user_id,sw.currency AS system_currency FROM public.ledger_postings lp JOIN public.transactions t ON t.id=lp.transaction_id LEFT JOIN public.wallets w ON w.id=lp.wallet_id LEFT JOIN public.system_wallets sw ON sw.id=lp.system_wallet_id ORDER BY lp.id DESC LIMIT 1000");
    res.json(r.rows.map(x=>Object.assign({},x,{amount:money(x.posting_amount)})));
  }));

  router.get("/admin/transactions/:id/status-history", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id);
    if (!Number.isSafeInteger(id) || id<=0) return fail(res,400,"Invalid transaction id.");
    const exists=await pool.query("SELECT id FROM public.transactions WHERE id=$1",[id]);
    if (!exists.rowCount) return fail(res,404,"Transaction not found.");
    const r=await pool.query("SELECT h.*,u.name AS actor_name,u.email AS actor_email,u.role AS actor_role FROM public.transaction_status_history h LEFT JOIN public.users u ON u.id=h.changed_by WHERE h.transaction_id=$1 ORDER BY h.id DESC",[id]);
    res.json(r.rows);
  }));


  // Administrator Web Push subscriptions (one subscription per browser/device).
  router.get("/push/vapid-public-key", current, (req,res) => {
    const config=vapidConfig();
    if(!config)return fail(res,503,"Administrator push alerts are not configured on this server yet.");
    res.setHeader("Cache-Control","no-store");
    res.json({publicKey:config.publicKey});
  });
  router.post("/push/subscribe", current, admin, wrap(async(req,res)=>{
    const sub=req.body.subscription||req.body;
    const endpoint=clean(sub.endpoint,2048), p256dh=clean(sub.keys?.p256dh,256), auth=clean(sub.keys?.auth,256);
    let validEndpoint=false;
    try{validEndpoint=new URL(endpoint).protocol==="https:"}catch{}
    if(!validEndpoint||p256dh.length<40||auth.length<16)return fail(res,400,"The browser returned an invalid push subscription.");
    await ensurePushSchema(pool);
    await pool.query(`INSERT INTO public.admin_push_subscriptions(admin_user_id,endpoint,p256dh,auth,user_agent)
      VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(endpoint) DO UPDATE SET admin_user_id=EXCLUDED.admin_user_id,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth,user_agent=EXCLUDED.user_agent`,
      [req.user.id,endpoint,p256dh,auth,clean(req.get("user-agent"),500)]);
    res.status(201).json({ok:true,message:"Push alerts are enabled on this device."});
  }));
  router.delete("/push/subscribe", current, admin, wrap(async(req,res)=>{
    const endpoint=clean(req.body.endpoint,2048);
    if(endpoint){await ensurePushSchema(pool);await pool.query("DELETE FROM public.admin_push_subscriptions WHERE admin_user_id=$1 AND endpoint=$2",[req.user.id,endpoint]);}
    res.json({ok:true});
  }));

  router.post("/push/customer-subscribe", current, wrap(async(req,res)=>{
    const sub=req.body.subscription||req.body;
    const endpoint=clean(sub.endpoint,2048),p256dh=clean(sub.keys?.p256dh,256),auth=clean(sub.keys?.auth,256);
    let validEndpoint=false;try{validEndpoint=new URL(endpoint).protocol==="https:"}catch{}
    if(!validEndpoint||p256dh.length<40||auth.length<16)return fail(res,400,"The browser returned an invalid push subscription.");
    await ensureCustomerSchema(pool);
    await pool.query(`INSERT INTO public.customer_push_subscriptions(user_id,endpoint,p256dh,auth,user_agent)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(endpoint) DO UPDATE SET user_id=EXCLUDED.user_id,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth,user_agent=EXCLUDED.user_agent`,
      [req.user.id,endpoint,p256dh,auth,clean(req.get("user-agent"),500)]);
    res.status(201).json({ok:true,message:"Customer push notifications are enabled on this device."});
  }));
  router.delete("/push/customer-subscribe", current, wrap(async(req,res)=>{
    const endpoint=clean(req.body.endpoint,2048);
    if(endpoint){await ensureCustomerSchema(pool);await pool.query("DELETE FROM public.customer_push_subscriptions WHERE user_id=$1 AND endpoint=$2",[req.user.id,endpoint]);}
    res.json({ok:true});
  }));
  router.post("/push/test", current, admin, wrap(async(req,res)=>{
    const result=await sendAdminPush(pool,{title:"DUTSTAR BANK test alert",body:"Push notifications are working on this administrator device.",page:"Support",tag:"dutstar-admin-push-test-"+Date.now(),category:"systemAlerts"});
    if(!result.configured)return fail(res,503,"Push is not configured. Check the VAPID public/private key pair in Railway.");
    if(result.skipped)return fail(res,409,"Administrator push alerts are disabled in Admin Settings.");
    if(!result.subscriptions)return fail(res,409,"No administrator devices are enrolled. Select Enable alerts on the admin device first.");
    if(!result.sent)return fail(res,502,"No push provider accepted the test alert. Check the device subscription and server logs.");
    res.json({ok:true,...result,message:"Test alert accepted by "+result.sent+" administrator device(s)."});
  }));

  // Public guest support: email recipients can start and continue a conversation without a DUTSTAR account.
  const publicSupportLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false });
  const supportTokenHash = token => crypto.createHash("sha256").update(String(token)).digest("hex");
  router.post("/support/public/conversations", publicSupportLimiter, wrap(async (req,res) => {
    const name=clean(req.body.name,100), email=clean(req.body.email,254).toLowerCase();
    const subject=clean(req.body.subject,120), message=clean(req.body.message,4000);
    if(name.length<2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || subject.length<3 || message.length<1)
      return fail(res,400,"Enter your name, a valid email address, subject and message.");
    const token=crypto.randomBytes(32).toString("base64url");
    const conversation=await tx(async db=>{
      const c=(await db.query("INSERT INTO public.support_conversations(user_id,subject,guest_name,guest_email,guest_access_token_hash) VALUES(NULL,$1,$2,$3,$4) RETURNING id,subject,status,created_at,last_message_at",[subject,name,email,supportTokenHash(token)])).rows[0];
      await db.query("INSERT INTO public.support_messages(conversation_id,sender_id,sender_label,message) VALUES($1,NULL,$2,$3)",[c.id,"Guest · "+name,message]);
      return c;
    });
    sendAdminPush(pool,{title:"New customer support request",body:"A visitor submitted a new support request. Open Admin Support to respond.",page:"Support",tag:"support-"+conversation.id,category:"supportMessages"}).catch(()=>{});
    res.status(201).json({ok:true,conversation,accessToken:token,message:"Your support conversation is open. Keep this secure link to return to it."});
  }));
  router.get("/support/public/conversations/:id/messages", publicSupportLimiter, wrap(async(req,res)=>{
    const id=Number(req.params.id),token=String(req.get("x-support-token")||"");
    if(!Number.isSafeInteger(id)||id<=0||token.length<32)return fail(res,404,"Support conversation not found.");
    const c=(await pool.query("SELECT id,subject,status,created_at,last_message_at FROM public.support_conversations WHERE id=$1 AND user_id IS NULL AND guest_access_token_hash=$2",[id,supportTokenHash(token)])).rows[0];
    if(!c)return fail(res,404,"Support conversation not found.");
    const messages=await pool.query("SELECT m.id,m.message,m.created_at,COALESCE(m.sender_label,u.name,'DUTSTAR Support') AS sender_name,COALESCE(u.role,'guest') AS sender_role FROM public.support_messages m LEFT JOIN public.users u ON u.id=m.sender_id WHERE m.conversation_id=$1 ORDER BY m.id",[id]);
    res.json({conversation:c,messages:messages.rows});
  }));
  router.post("/support/public/conversations/:id/messages", publicSupportLimiter, wrap(async(req,res)=>{
    const id=Number(req.params.id),token=String(req.get("x-support-token")||""),message=clean(req.body.message,4000);
    if(!Number.isSafeInteger(id)||id<=0||token.length<32)return fail(res,404,"Support conversation not found.");
    if(!message)return fail(res,400,"Enter a message before sending.");
    const c=(await pool.query("SELECT id FROM public.support_conversations WHERE id=$1 AND user_id IS NULL AND guest_access_token_hash=$2 AND status<>'closed'",[id,supportTokenHash(token)])).rows[0];
    if(!c)return fail(res,404,"This conversation is unavailable or closed.");
    const saved=await tx(async db=>{
      const m=(await db.query("INSERT INTO public.support_messages(conversation_id,sender_id,sender_label,message) VALUES($1,NULL,'Guest',$2) RETURNING id,message,created_at,sender_label AS sender_name",[id,message])).rows[0];
      await db.query("UPDATE public.support_conversations SET last_message_at=now(),status='pending' WHERE id=$1",[id]);
      return m;
    });
    sendAdminPush(pool,{title:"New guest support message",body:"A visitor replied to a support conversation. Open Admin Support to respond.",page:"Support",tag:"support-"+id,category:"supportReplies"}).catch(()=>{});
    res.status(201).json(saved);
  }));

  router.get("/support/conversations", current, wrap(async (req,res) => {
    const r=await pool.query("SELECT c.*, (SELECT message FROM public.support_messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_message FROM public.support_conversations c WHERE c.user_id=$1 ORDER BY c.last_message_at DESC",[req.user.id]);
    res.json(r.rows);
  }));

  router.post("/support/conversations", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.supportAccess)return fail(res,403,"Customer support self-service is disabled by the administrator.");
    const subject=clean(req.body.subject,120), message=clean(req.body.message,4000);
    if(subject.length<3 || message.length<1) return fail(res,400,"Enter a subject and message.");
    const result=await tx(async db=>{
      const c=(await db.query("INSERT INTO public.support_conversations(user_id,subject) VALUES($1,$2) RETURNING *",[req.user.id,subject])).rows[0];
      const m=(await db.query("INSERT INTO public.support_messages(conversation_id,sender_id,message) VALUES($1,$2,$3) RETURNING *",[c.id,req.user.id,message])).rows[0];
      await audit(db,req.user.id,"SUPPORT_CONVERSATION_CREATED","Conversation "+c.id+" created.");
      return {conversation:c,message:m};
    });
    sendAdminPush(pool,{title:"New customer support request",body:"A signed-in customer opened a support conversation. Open Admin Support to respond.",page:"Support",tag:"support-"+result.conversation.id,category:"supportMessages"}).catch(()=>{});
    res.status(201).json(result);
  }));

  router.get("/support/conversations/:id/messages", current, wrap(async (req,res) => {
    const id=Number(req.params.id);
    const c=(await pool.query("SELECT id,user_id FROM public.support_conversations WHERE id=$1",[id])).rows[0];
    if(!c || (c.user_id!==req.user.id && !["super_admin","staff_admin"].includes(req.user.role))) return fail(res,404,"Conversation not found.");
    const r=await pool.query("SELECT m.*,COALESCE(m.sender_label,u.name,'DUTSTAR Support') AS sender_name,COALESCE(u.role,'guest') AS sender_role FROM public.support_messages m LEFT JOIN public.users u ON u.id=m.sender_id WHERE m.conversation_id=$1 ORDER BY m.id",[id]);
    res.json(r.rows);
  }));

  router.post("/support/conversations/:id/messages", current, wrap(async (req,res) => {
    const id=Number(req.params.id), message=clean(req.body.message,4000);
    if(!message) return fail(res,400,"Message cannot be empty.");
    const c=(await pool.query("SELECT * FROM public.support_conversations WHERE id=$1",[id])).rows[0];
    if(!c || (c.user_id!==req.user.id && !["super_admin","staff_admin"].includes(req.user.role))) return fail(res,404,"Conversation not found.");
    const result=await tx(async db=>{
      const m=(await db.query("INSERT INTO public.support_messages(conversation_id,sender_id,message) VALUES($1,$2,$3) RETURNING *",[id,req.user.id,message])).rows[0];
      await db.query("UPDATE public.support_conversations SET last_message_at=now(),status=CASE WHEN $2 THEN 'pending' ELSE 'open' END WHERE id=$1",[id,req.user.role==="customer"]);
      await audit(db,req.user.id,"SUPPORT_MESSAGE_SENT","Message added to conversation "+id);
      return m;
    });
    if(req.user.role==="customer") sendAdminPush(pool,{title:"New customer support message",body:"A customer replied to a support conversation. Open Admin Support to respond.",page:"Support",tag:"support-"+id,category:"supportReplies"}).catch(()=>{});
    res.status(201).json(result);
  }));

  router.get("/admin/support/conversations", current, admin, wrap(async (req,res) => {
    const r=await pool.query("SELECT c.*,COALESCE(u.name,c.guest_name,'Guest visitor') AS customer_name,COALESCE(u.email,c.guest_email) AS email,u.account_no FROM public.support_conversations c LEFT JOIN public.users u ON u.id=c.user_id ORDER BY c.last_message_at DESC LIMIT 500");
    res.json(r.rows);
  }));

  router.patch("/admin/support/conversations/:id", current, admin, wrap(async (req,res) => {
    const status=clean(req.body.status,20);
    if(!["open","pending","closed"].includes(status)) return fail(res,400,"Invalid support status.");
    const r=await pool.query("UPDATE public.support_conversations SET status=$1,assigned_to=$2 WHERE id=$3 RETURNING *",[status,req.user.id,Number(req.params.id)]);
    if(!r.rowCount) return fail(res,404,"Conversation not found.");
    await audit(pool,req.user.id,"SUPPORT_STATUS_CHANGED","Conversation "+req.params.id+" set to "+status);
    res.json(r.rows[0]);
  }));


  const vaultModes={1:{name:"Essential",amount:500000,features:["Protected private vault","Account overview","Vault security settings","International transfer access"]},2:{name:"Plus",amount:950000,features:["All Essential features","Customer wallet freeze and unfreeze","Outgoing transfer controls","International transfer access","Custom sender name for international transfers"]},3:{name:"Professional",amount:1400000,features:["All Plus features","Paystack-verified wallet funding access","Transaction review and correction requests","International transfer access","Custom sender name for international transfers","Recipient email alerts for international transfers","Custom recipient email notification templates"]},4:{name:"Premium",amount:2900000,features:["All Professional features","Advanced wallet controls","Extended audit history","Priority support","International transfer access","Custom sender name for international transfers","Recipient email alerts for international transfers","Custom recipient email notification templates"]}};
  async function activeVaultMode(uid){
    const r=await pool.query("SELECT mode,starts_at,expires_at,status FROM public.vault_mode_subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=now() AND expires_at>now() ORDER BY mode DESC,expires_at DESC LIMIT 1",[uid]);
    return r.rows[0]||null;
  }
  router.get("/vault/mode-status",current,wrap(async(req,res)=>{
    const mode=await activeVaultMode(req.user.id);
    res.json({active:!!mode,mode:mode?Number(mode.mode):0,startsAt:mode?.starts_at||null,expiresAt:mode?.expires_at||null,recipientEmailEnabled:!!mode&&[3,4].includes(Number(mode.mode))});
  }));



  const ensureVaultMailboxSchema=async()=>{await pool.query("CREATE TABLE IF NOT EXISTS public.vault_mailbox_addresses(id bigserial PRIMARY KEY,user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,local_part text NOT NULL UNIQUE,created_at timestamptz NOT NULL DEFAULT now())");await pool.query("CREATE TABLE IF NOT EXISTS public.vault_mailbox_messages(id bigserial PRIMARY KEY,user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,direction text NOT NULL CHECK(direction IN ('inbound','outbound')),from_email text NOT NULL,to_emails jsonb NOT NULL DEFAULT '[]'::jsonb,subject text NOT NULL DEFAULT '(no subject)',text_body text NOT NULL DEFAULT '',provider_message_id text UNIQUE,is_read boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now())");await pool.query("CREATE INDEX IF NOT EXISTS vault_mailbox_user_date_idx ON public.vault_mailbox_messages(user_id,created_at DESC)");await pool.query("CREATE TABLE IF NOT EXISTS public.vault_email_daily_usage(user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,mode integer NOT NULL,usage_date date NOT NULL,sent_count integer NOT NULL DEFAULT 0,PRIMARY KEY(user_id,mode,usage_date))")};
  const requireVaultMailbox=async(req,res)=>{const mode=await activeVaultMode(req.user.id);const policy=await readAdminSettings();if(!mode||![3,4].includes(Number(mode.mode))||!policy.vault["mode"+Number(mode.mode)]||!policy.vault.modeEmailAlerts){fail(res,403,"Vault Mailbox is available only with an active MODE 3 or MODE 4 subscription.");return null}if(!req.session.vaultUnlockedAt||(Date.now()-req.session.vaultUnlockedAt>10*60*1000&&!(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil))){fail(res,423,"Unlock your Private Vault to access Vault Mailbox.");return null}return mode};
  router.get("/vault/mailbox",current,wrap(async(req,res)=>{const mode=await requireVaultMailbox(req,res);if(!mode)return;await ensureVaultMailboxSchema();const [addresses,messages,usage]=await Promise.all([pool.query("SELECT id,local_part,local_part||'@dutstar.online' AS email,created_at FROM public.vault_mailbox_addresses WHERE user_id=$1 ORDER BY id",[req.user.id]),pool.query("SELECT id,direction,from_email,to_emails,subject,left(text_body,240) AS preview,is_read,created_at FROM public.vault_mailbox_messages WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",[req.user.id]),pool.query("SELECT sent_count FROM public.vault_email_daily_usage WHERE user_id=$1 AND mode=$2 AND usage_date=current_date",[req.user.id,Number(mode.mode)])]);const settings=await readAdminSettings();res.json({mode:Number(mode.mode),addresses:addresses.rows,messages:messages.rows,dailyLimit:settings.emailLimits["mode"+mode.mode],sentToday:Number(usage.rows[0]?.sent_count||0)})}));
  router.post("/vault/mailbox/addresses",current,wrap(async(req,res)=>{const mode=await requireVaultMailbox(req,res);if(!mode)return;await ensureVaultMailboxSchema();const local=clean(req.body.localPart,32).toLowerCase();if(!/^[a-z0-9](?:[a-z0-9._-]{0,22}[a-z0-9])?$/.test(local)||local.includes(".."))return fail(res,400,"Use 2–24 lowercase letters, numbers, dots, underscores or hyphens for the sender name.");const existing=await pool.query("SELECT count(*)::int AS n FROM public.vault_mailbox_addresses WHERE user_id=$1",[req.user.id]);if(existing.rows[0].n>=2)return fail(res,409,"You can register up to two custom @dutstar.online sender addresses.");try{const row=(await pool.query("INSERT INTO public.vault_mailbox_addresses(user_id,local_part) VALUES($1,$2) RETURNING id,local_part,local_part||'@dutstar.online' AS email,created_at",[req.user.id,local])).rows[0];await audit(pool,req.user.id,"VAULT_MAILBOX_ADDRESS_CREATED","Created custom Vault mailbox address "+local+"@dutstar.online");res.status(201).json(row)}catch(e){if(e.code==="23505")return fail(res,409,"That sender address is already in use.");throw e}}));
  router.delete("/vault/mailbox/addresses/:id",current,wrap(async(req,res)=>{const mode=await requireVaultMailbox(req,res);if(!mode)return;await ensureVaultMailboxSchema();const r=await pool.query("DELETE FROM public.vault_mailbox_addresses WHERE id=$1 AND user_id=$2 RETURNING id",[Number(req.params.id),req.user.id]);if(!r.rowCount)return fail(res,404,"Sender address not found.");res.json({ok:true})}));
  router.get("/vault/mailbox/:id",current,wrap(async(req,res)=>{const mode=await requireVaultMailbox(req,res);if(!mode)return;await ensureVaultMailboxSchema();const row=(await pool.query("SELECT * FROM public.vault_mailbox_messages WHERE id=$1 AND user_id=$2",[Number(req.params.id),req.user.id])).rows[0];if(!row)return fail(res,404,"Message not found.");if(!row.is_read)await pool.query("UPDATE public.vault_mailbox_messages SET is_read=true WHERE id=$1 AND user_id=$2",[row.id,req.user.id]);res.json(row)}));
  router.post("/vault/mailbox/send",current,wrap(async(req,res)=>{const mode=await requireVaultMailbox(req,res);if(!mode)return;await ensureVaultMailboxSchema();const settings=await readAdminSettings(),level=Number(mode.mode),limit=settings.emailLimits["mode"+level];if(limit<=0)return fail(res,403,"Custom email sending is disabled for your current MODE.");const fromId=Number(req.body.addressId),address=(await pool.query("SELECT local_part FROM public.vault_mailbox_addresses WHERE id=$1 AND user_id=$2",[fromId,req.user.id])).rows[0];if(!address)return fail(res,403,"Choose one of your registered DUTSTAR sender addresses.");const to=String(req.body.to||"").trim().toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))return fail(res,400,"Enter a valid recipient email address.");const subject=clean(req.body.subject,180),body=String(req.body.message||"").trim();if(!subject||!body||body.length>10000)return fail(res,400,"Enter a subject and a message of up to 10,000 characters.");if(!process.env.RESEND_API_KEY)return fail(res,503,"Email delivery is not configured.");const client=await pool.connect();try{await client.query("BEGIN");const usage=(await client.query("INSERT INTO public.vault_email_daily_usage(user_id,mode,usage_date,sent_count) VALUES($1,$2,current_date,0) ON CONFLICT(user_id,mode,usage_date) DO UPDATE SET sent_count=public.vault_email_daily_usage.sent_count RETURNING sent_count",[req.user.id,level])).rows[0];if(Number(usage.sent_count)>=limit){await client.query("ROLLBACK");return fail(res,429,"You have reached your MODE "+level+" daily email limit of "+limit+".")}await client.query("UPDATE public.vault_email_daily_usage SET sent_count=sent_count+1 WHERE user_id=$1 AND mode=$2 AND usage_date=current_date",[req.user.id,level]);await client.query("COMMIT")}catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}const from=address.local_part+"@dutstar.online";try{const response=await fetch("https://api.resend.com/emails",{method:"POST",headers:{Authorization:"Bearer "+process.env.RESEND_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({from:"DUTSTAR BANK <"+from+">",to:[to],subject,text:body,reply_to:from}),signal:AbortSignal.timeout(20000)});const result=await response.json().catch(()=>({}));if(!response.ok||!result.id)throw new Error(result.message||"Email provider rejected the message.");const row=(await pool.query("INSERT INTO public.vault_mailbox_messages(user_id,direction,from_email,to_emails,subject,text_body,provider_message_id) VALUES($1,'outbound',$2,$3::jsonb,$4,$5,$6) RETURNING id",[req.user.id,from,JSON.stringify([to]),subject,body,result.id])).rows[0];res.json({ok:true,id:row.id})}catch(e){await pool.query("UPDATE public.vault_email_daily_usage SET sent_count=GREATEST(0,sent_count-1) WHERE user_id=$1 AND mode=$2 AND usage_date=current_date",[req.user.id,level]);throw e}}));
  const fundingFxSchemaReady=pool.query("ALTER TABLE public.ledger_requests ADD COLUMN IF NOT EXISTS usd_equivalent_cents bigint, ADD COLUMN IF NOT EXISTS usd_fx_rate numeric(24,12), ADD COLUMN IF NOT EXISTS usd_fx_rate_date date").catch(error=>{console.error("Vault funding FX schema update failed:",error.message);throw error;});
  const frankfurterBaseUrl=(process.env.FRANKFURTER_API_BASE_URL||"https://api.frankfurter.dev/v2").trim().replace(/\/+$/,"");
  const frankfurterTimeoutMs=Math.min(30000,Math.max(1000,Number(process.env.FRANKFURTER_REQUEST_TIMEOUT_MS)||8000));
  const frankfurterRateCacheTtlMs=Math.min(86400000,Math.max(0,Number(process.env.FRANKFURTER_RATE_CACHE_TTL_MS)||1800000));
  const frankfurterCurrencyCacheTtlMs=Math.min(604800000,Math.max(60000,Number(process.env.FRANKFURTER_CURRENCY_CACHE_TTL_MS)||21600000));
  const frankfurterFallbackCacheTtlMs=900000;
  // Shared Frankfurter v2 rate fetcher used by funding and international transfers.
  const frankfurterRateCache=new Map();
  const frankfurterRateRequests=new Map();
  async function fetchFrankfurterRate(baseCurrency,quoteCurrency){
    const base=clean(baseCurrency,3).toUpperCase(),quote=clean(quoteCurrency,3).toUpperCase();
    if(!/^[A-Z]{3}$/.test(base)||!/^[A-Z]{3}$/.test(quote))throw new Error("FRANKFURTER_INVALID_CURRENCY_PAIR");
    if(base===quote)return {rate:1,date:new Date().toISOString().slice(0,10),source:"identity"};
    const key=base+":"+quote,cached=frankfurterRateCache.get(key);
    if(cached&&cached.expires>Date.now())return cached.value;
    if(frankfurterRateRequests.has(key))return frankfurterRateRequests.get(key);
    const request=(async()=>{
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),frankfurterTimeoutMs);
      try{
        const url=frankfurterBaseUrl+"/rate/"+encodeURIComponent(base)+"/"+encodeURIComponent(quote);
        const response=await fetch(url,{method:"GET",headers:{Accept:"application/json"},signal:controller.signal});
        if(!response.ok)throw new Error("FRANKFURTER_HTTP_"+response.status);
        const data=await response.json(),rate=Number(data&&data.rate);
        if(!data||String(data.base||"").toUpperCase()!==base||String(data.quote||"").toUpperCase()!==quote||!Number.isFinite(rate)||rate<=0||typeof data.date!=="string"||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(data.date))throw new Error("FRANKFURTER_INVALID_RATE_RESPONSE");
        const value={rate,date:data.date,source:"Frankfurter"};
        frankfurterRateCache.set(key,{value,expires:Date.now()+frankfurterRateCacheTtlMs});
        return value;
      }catch(error){
        if(error&&error.name==="AbortError")throw new Error("FRANKFURTER_TIMEOUT");
        throw error;
      }finally{
        clearTimeout(timer);
        frankfurterRateRequests.delete(key);
      }
    })();
    frankfurterRateRequests.set(key,request);
    return request;
  }
  async function frankfurterToUsd(currency){
    return fetchFrankfurterRate(clean(currency,3).toUpperCase(),"USD");
  }
  const internationalFxCache=frankfurterRateCache;
  let internationalCurrenciesCache=null;
  const fallbackInternationalCurrencies=[
    ["AUD","Australian dollar"],["BGN","Bulgarian lev"],["BRL","Brazilian real"],["CAD","Canadian dollar"],["CHF","Swiss franc"],["CNY","Chinese yuan"],["CZK","Czech koruna"],["DKK","Danish krone"],["EUR","Euro"],["GBP","Pound sterling"],["HKD","Hong Kong dollar"],["HUF","Hungarian forint"],["IDR","Indonesian rupiah"],["ILS","Israeli new shekel"],["INR","Indian rupee"],["ISK","Icelandic krona"],["JPY","Japanese yen"],["KRW","South Korean won"],["MXN","Mexican peso"],["MYR","Malaysian ringgit"],["NOK","Norwegian krone"],["NZD","New Zealand dollar"],["PHP","Philippine peso"],["PLN","Polish złoty"],["RON","Romanian leu"],["SEK","Swedish krona"],["SGD","Singapore dollar"],["THB","Thai baht"],["TRY","Turkish lira"],["USD","US dollar"],["ZAR","South African rand"]
  ].map(([code,name])=>({code,name}));
  async function getInternationalCurrencies(){
    if(internationalCurrenciesCache&&internationalCurrenciesCache.expires>Date.now())return internationalCurrenciesCache.value;
    const stale=internationalCurrenciesCache?.value||null;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),frankfurterTimeoutMs);
    try{
      const response=await fetch(frankfurterBaseUrl+"/currencies?scope=all",{headers:{Accept:"application/json"},signal:controller.signal});
      if(!response.ok)throw new Error("FRANKFURTER_CURRENCIES_HTTP_"+response.status);
      const data=await response.json();
      if(!Array.isArray(data)||!data.length)throw new Error("FRANKFURTER_CURRENCIES_INVALID");
      const value=data.map(item=>({code:String(item.iso_code||item.currency||item.code||"").toUpperCase(),name:String(item.name||item.iso_code||item.currency||item.code||"")})).filter(item=>/^[A-Z]{3}$/.test(item.code));
      if(!value.length)throw new Error("FRANKFURTER_CURRENCIES_EMPTY");
      internationalCurrenciesCache={value,expires:Date.now()+frankfurterCurrencyCacheTtlMs};
      return value;
    }catch(error){
      console.error("Frankfurter currency catalogue unavailable; using cached/fallback list:",error.message);
      const value=stale||fallbackInternationalCurrencies;
      internationalCurrenciesCache={value,expires:Date.now()+frankfurterFallbackCacheTtlMs};
      return value;
    }finally{clearTimeout(timer)}
  }
  async function internationalFxRate(from,to){
    const base=clean(from,3).toUpperCase(),quote=clean(to,3).toUpperCase();
    if(!currencies.includes(base))throw new Error("Choose a supported origin wallet currency.");
    const supported=await getInternationalCurrencies();
    if(!supported.some(item=>item.code===quote))throw new Error("The selected destination currency is not currently covered by the exchange-rate catalogue.");
    try{return await fetchFrankfurterRate(base,quote)}
    catch(directError){
      // Some providers publish a currency only against USD. Build a validated cross-rate
      // from the two USD legs before treating the destination pair as unavailable.
      if(base==="USD"||quote==="USD")throw directError;
      try{
        const [baseToUsd,usdToQuote]=await Promise.all([fetchFrankfurterRate(base,"USD"),fetchFrankfurterRate("USD",quote)]);
        const rate=Number(baseToUsd.rate)*Number(usdToQuote.rate);
        if(!Number.isFinite(rate)||rate<=0)throw new Error("FRANKFURTER_INVALID_CROSS_RATE");
        return {rate,date:baseToUsd.date<usdToQuote.date?baseToUsd.date:usdToQuote.date,source:"Frankfurter USD cross-rate"};
      }catch(crossError){
        // Last-resort daily reference fallback for ISO currencies not covered by Frankfurter.
        // Frankfurter remains the preferred source whenever its direct or USD cross-rate exists.
        try{
          const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),frankfurterTimeoutMs);
          let fallbackData;
          try{
            const fallback=await fetch("https://open.er-api.com/v6/latest/USD",{headers:{Accept:"application/json"},signal:controller.signal});
            if(!fallback.ok)throw new Error("FX_FALLBACK_HTTP_"+fallback.status);
            fallbackData=await fallback.json();
          }finally{clearTimeout(timer)}
          const rates=fallbackData&&fallbackData.rates||{};
          const usdToBase=base==="USD"?1:Number(rates[base]),usdToQuote=quote==="USD"?1:Number(rates[quote]);
          if(fallbackData.result!=="success"||!Number.isFinite(usdToBase)||usdToBase<=0||!Number.isFinite(usdToQuote)||usdToQuote<=0)throw new Error("FX_FALLBACK_PAIR_UNAVAILABLE");
          const rate=usdToQuote/usdToBase,timestamp=Number(fallbackData.time_last_update_unix||0);
          const date=timestamp?new Date(timestamp*1000).toISOString().slice(0,10):new Date().toISOString().slice(0,10);
          return {rate,date,source:"ExchangeRate-API USD cross-rate (fallback)"};
        }catch(fallbackError){
          console.error("Frankfurter and fallback FX lookups failed:",directError.message,crossError.message,fallbackError.message);
          throw fallbackError;
        }
      }
    }
  }
  const modeFundingCapsCents={1:15000000,2:35000000,3:150000000};
  router.get("/vault/funding-quote",current,wrap(async(req,res)=>{
    const currency=clean(req.query.currency,3).toUpperCase(),amount=Number(req.query.amount||0);
    if(!currencies.includes(currency)||!Number.isFinite(amount)||amount<=0||amount>1000000000)return fail(res,400,"Choose a supported wallet currency and valid amount.");
    await fundingFxSchemaReady;
    let fx;
    try{fx=await frankfurterToUsd(currency)}catch(error){console.error("Frankfurter funding quote unavailable:",error.message);return fail(res,503,"The exchange-rate service is temporarily unavailable. Funding limit checks cannot be completed right now.");}
    const usdEquivalentCents=Math.round(toCents(amount)*fx.rate);
    res.json({currency,amount:Number(amount.toFixed(2)),baseCurrency:"USD",usdEquivalent:Number((usdEquivalentCents/100).toFixed(2)),rate:fx.rate,rateDate:fx.date,source:fx.source});
  }));
  router.post("/vault/funding-requests",current,wrap(async(req,res)=>{
    const currency=clean(req.body.currency,3).toUpperCase(),type=clean(req.body.type,20),description=clean(req.body.description,240),activityAt=new Date(req.body.activityAt),amount=Number(req.body.amount);
    if(!currencies.includes(currency)||!validAmount(amount)||!["credit_review","debit_review"].includes(type)||description.length<3||!req.body.activityAt||Number.isNaN(activityAt.getTime()))return fail(res,400,"Provide a valid wallet currency, credit/debit action, amount, description and activity date.");
    if(!req.session.vaultUnlockedAt||(Date.now()-req.session.vaultUnlockedAt>10*60*1000&&!(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil)))return fail(res,423,"Unlock your Private Vault before submitting a funding request.");
    if(await activeRestriction(pool,req.user.id,"vault_access")||await activeRestriction(pool,req.user.id,"wallet_access"))return fail(res,403,"Wallet funding is restricted. Contact support.");
    await fundingFxSchemaReady;
    const mode=await activeVaultMode(req.user.id);
    if(!mode)return fail(res,403,"An active Vault Mode is required to submit wallet funding requests.");
    const wallet=(await pool.query("SELECT id,balance_cents FROM public.wallets WHERE user_id=$1 AND currency=$2 AND status='active' LIMIT 1",[req.user.id,currency])).rows[0];
    if(!wallet)return fail(res,404,"No active wallet was found for the selected currency.");
    const value=toCents(amount);
    if(type==="debit_review"&&Number(wallet.balance_cents)<=0)return fail(res,409,"Your selected wallet has no positive available balance to debit.");
    if(type==="debit_review"&&Number(wallet.balance_cents)<value)return fail(res,409,"The debit amount exceeds your available wallet balance.");
    let fx=null,usdEquivalentCents=null;
    if(type==="credit_review"&&Number(mode.mode)<4){
      try{fx=await frankfurterToUsd(currency)}catch(error){console.error("Frankfurter funding limit check failed:",error.message);return fail(res,503,"Frankfurter exchange rates are unavailable. Your funding request was not submitted; please try again later.");}
      usdEquivalentCents=Math.round(value*fx.rate);
    }
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)",[Number(req.user.id)]);
      const freshMode=(await client.query("SELECT mode,starts_at,expires_at,status FROM public.vault_mode_subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=now() AND expires_at>now() ORDER BY mode DESC,expires_at DESC LIMIT 1 FOR SHARE",[req.user.id])).rows[0];
      if(!freshMode){await client.query("ROLLBACK");return fail(res,403,"An active Vault Mode is required to submit wallet funding requests.");}
      const ref=reference(),requestDescription="Activity date: "+activityAt.toISOString()+" · "+description;
      if(type==="credit_review"&&Number(freshMode.mode)<4){
        const maxCurrencies=Number(freshMode.mode)>=3?2:1;
        const existing=(await client.query("SELECT id,currency,amount_cents,usd_equivalent_cents FROM public.ledger_requests WHERE user_id=$1 AND request_type='credit_review' AND status IN ('pending','approved') AND created_at >= $2 ORDER BY id FOR UPDATE",[req.user.id,freshMode.starts_at])).rows;
        const eligible=new Set(existing.map(x=>x.currency));eligible.add(currency);
        if(eligible.size>maxCurrencies){await client.query("ROLLBACK");return fail(res,403,"Your active Mode "+freshMode.mode+" allows funding in up to "+maxCurrencies+" wallet currency"+(maxCurrencies===1?"":"ies")+" per subscription period.");}
        let usedCents=0;
        for(const item of existing){
          let stored=Number(item.usd_equivalent_cents||0);
          if(!stored){
            const historicalFx=await frankfurterToUsd(item.currency);
            stored=Math.round(Number(item.amount_cents)*historicalFx.rate);
            await client.query("UPDATE public.ledger_requests SET usd_equivalent_cents=$1,usd_fx_rate=$2,usd_fx_rate_date=$3 WHERE id=$4",[stored,historicalFx.rate,historicalFx.date,item.id]);
          }
          usedCents+=stored;
        }
        const cap=modeFundingCapsCents[Number(freshMode.mode)];
        if(cap!==undefined&&usedCents+usdEquivalentCents>cap){await client.query("ROLLBACK");return fail(res,403,"This credit exceeds your Mode "+freshMode.mode+" aggregate funding allowance. Used: $"+(usedCents/100).toFixed(2)+"; requested: $"+(usdEquivalentCents/100).toFixed(2)+"; limit: $"+(cap/100).toFixed(2)+".");}
      }
      const credit=type==="credit_review";
      let transactionId=null,transactionRef=null,row;
      const walletLocked=(await client.query("SELECT id,balance_cents FROM public.wallets WHERE user_id=$1 AND currency=$2 AND status='active' FOR UPDATE",[req.user.id,currency])).rows[0];
      const system=(await client.query("SELECT * FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[currency])).rows[0];
      if(!walletLocked||!system){await client.query("ROLLBACK");return fail(res,404,"The selected currency wallet is unavailable.");}
      if(!credit&&Number(walletLocked.balance_cents)<=0){await client.query("ROLLBACK");return fail(res,409,"Your selected wallet has no positive available balance to debit.");}
      if(!credit&&Number(walletLocked.balance_cents)<value){await client.query("ROLLBACK");return fail(res,409,"The debit amount exceeds your available wallet balance.");}
      const txRef=reference();
      const transactionType=credit?"sandbox_credit":"sandbox_debit";
      const transactionDescription=description;
      const metadata={channel:"dutstar_internal_sandbox_ledger",sandbox:true,external_settlement:false,activity_date:activityAt.toISOString(),posted_at:new Date().toISOString(),direction:credit?"credit":"debit",fx_base_currency:fx?"USD":null,fx_rate:fx?String(fx.rate):null,fx_rate_date:fx?fx.date:null,usd_equivalent_cents:usdEquivalentCents==null?null:String(usdEquivalentCents)};
      const tr=(await client.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata,created_at) VALUES($1,$2,$3,$4,$5,$6,'completed',$7,$8,$9,$10) RETURNING id",[txRef,credit?null:req.user.id,credit?req.user.id:null,currency,value,transactionType,transactionDescription,req.user.id,JSON.stringify(metadata),activityAt.toISOString()])).rows[0];
      transactionId=tr.id;transactionRef=txRef;
      if(credit){
        await client.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[value,walletLocked.id]);
        await client.query("UPDATE public.system_wallets SET balance_cents=balance_cents-$1 WHERE id=$2",[value,system.id]);
        await addPosting(client,tr.id,null,system.id,"debit",value);
        await addPosting(client,tr.id,walletLocked.id,null,"credit",value);
      }else{
        await client.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2",[value,walletLocked.id]);
        await client.query("UPDATE public.system_wallets SET balance_cents=balance_cents+$1 WHERE id=$2",[value,system.id]);
        await addPosting(client,tr.id,walletLocked.id,null,"debit",value);
        await addPosting(client,tr.id,null,system.id,"credit",value);
      }
      await client.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,$3)",[tr.id,req.user.id,"Internal sandbox ledger "+(credit?"credit":"debit")+" posted directly. "+description]);
      row=(await client.query("INSERT INTO public.ledger_requests(reference,user_id,currency,amount_cents,request_type,description,status,reviewed_by,review_note,reviewed_at,transaction_id,usd_equivalent_cents,usd_fx_rate,usd_fx_rate_date) VALUES($1,$2,$3,$4,$5,$6,'approved',$7,$8,now(),$9,$10,$11,$12) RETURNING id,reference,currency,amount_cents,request_type,status,description,created_at,usd_equivalent_cents,usd_fx_rate,usd_fx_rate_date",[ref,req.user.id,currency,value,type,requestDescription,req.user.id,"Directly posted from DUTSTAR internal sandbox ledger; no administrator review.",transactionId,usdEquivalentCents,fx&&fx.rate||null,fx&&fx.date||null])).rows[0];
      await audit(client,req.user.id,credit?"VAULT_SANDBOX_CREDIT_POSTED":"VAULT_SANDBOX_DEBIT_POSTED",type+" "+currency+" "+money(value)+(fx?" = USD "+money(usdEquivalentCents):"")+(credit?" directly credited":" directly debited")+" from DUTSTAR internal sandbox ledger. Transaction "+transactionRef+". Mode "+freshMode.mode+". Reference "+ref);
      await client.query("COMMIT");
      res.status(201).json(Object.assign({},row,{amount:money(row.amount_cents),usdEquivalent:row.usd_equivalent_cents==null?null:money(row.usd_equivalent_cents),fxRate:row.usd_fx_rate,fxRateDate:row.usd_fx_rate_date,transactionReference:transactionRef,sandbox:credit}));
    }catch(error){await client.query("ROLLBACK");throw error}finally{client.release()}
  }));
  async function retireAbandonedModeCheckouts(db=pool){
    const result=await db.query("UPDATE public.vault_mode_subscriptions SET status='expired',updated_at=now() WHERE status='pending' AND created_at<=now()-interval '5 minutes' RETURNING id");
    return result.rowCount||0;
  }
  const modeCheckoutExpiryTimer=setInterval(()=>retireAbandonedModeCheckouts().catch(()=>{}),30000);
  if(modeCheckoutExpiryTimer.unref)modeCheckoutExpiryTimer.unref();
  async function verifyPaystack(referenceValue){
    if(!process.env.PAYSTACK_SECRET_KEY)throw new Error("PAYSTACK_NOT_CONFIGURED");
    const response=await fetch("https://api.paystack.co/transaction/verify/"+encodeURIComponent(referenceValue),{headers:{Authorization:"Bearer "+process.env.PAYSTACK_SECRET_KEY}});
    const data=await response.json();
    if(!response.ok||!data.status||!data.data)throw new Error("PAYMENT_VERIFY_FAILED");
    return data.data;
  }
  async function activateModePayment(referenceValue,transaction){
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const pending=(await client.query("SELECT * FROM public.vault_mode_subscriptions WHERE paystack_reference=$1 FOR UPDATE",[referenceValue])).rows[0];
      if(!pending){await client.query("ROLLBACK");return false}
      if(pending.status==="active"){await client.query("COMMIT");return true}
      if(transaction.status!=="success"||transaction.currency!=="NGN"||Number(transaction.amount)!==Number(pending.amount_kobo)||String(transaction.reference)!==referenceValue||String(transaction.metadata&&transaction.metadata.user_id)!==String(pending.user_id)||Number(transaction.metadata&&transaction.metadata.mode)!==Number(pending.mode)){
        await client.query("UPDATE public.vault_mode_subscriptions SET status='failed',updated_at=now() WHERE id=$1",[pending.id]);
        await client.query("COMMIT");return false;
      }
      const start=new Date(),end=new Date(start.getTime()+30*24*60*60*1000);
      await client.query("UPDATE public.vault_mode_subscriptions SET status='expired',updated_at=now() WHERE user_id=$1 AND status='active' AND expires_at<=now()",[pending.user_id]);
      await client.query("UPDATE public.vault_mode_subscriptions SET status='active',starts_at=$2,expires_at=$3,paystack_transaction_id=$4,updated_at=now() WHERE id=$1",[pending.id,start,end,String(transaction.id)]);
      await client.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,'VAULT_MODE_PURCHASED',$2)",[pending.user_id,"Mode "+pending.mode+" activated through verified Paystack payment "+referenceValue]);
      await client.query("COMMIT");return true;
    }catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}
  }
  router.get("/vault/modes",current,wrap(async(req,res)=>{
    await retireAbandonedModeCheckouts();
    const currentMode=await activeVaultMode(req.user.id);
    const level=currentMode?Number(currentMode.mode):0,tier=({0:"Standard",1:"Silver",2:"Gold",3:"Platinum",4:"VIP"}[level]||"Standard"),tierLabel=({0:"Standard 💳",1:"Silver 🥈",2:"Gold 🥇",3:"Platinum 🏛️",4:"VIP 🔰"}[level]||"Standard 💳");
    const settings=await readAdminSettings();res.json({modes:Object.entries(vaultModes).filter(([id])=>settings.vault["mode"+id]).map(([id,m])=>({id:Number(id),name:m.name,amount:settings.vaultPricing["mode"+id]/100,features:m.features})),subscription:currentMode,accountTier:{level,name:tier,label:tierLabel}});
  }));
  router.patch("/vault/wallets/:id/controls",current,wrap(async(req,res)=>{
    if(!req.session.vaultUnlockedAt||(Date.now()-req.session.vaultUnlockedAt>10*60*1000&&!(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil)))return fail(res,423,"Unlock your Private Vault before changing wallet controls.");
    const mode=await activeVaultMode(req.user.id),level=mode?Number(mode.mode):0;if(!mode||level<1)return fail(res,403,"An active Vault Mode is required for customer wallet controls.");
    const walletId=Number(req.params.id),status=clean(req.body.status,20),transferEnabled=req.body.transferEnabled;
    if(!Number.isSafeInteger(walletId)||!["active","frozen"].includes(status)||typeof transferEnabled!=="boolean")return fail(res,400,"Provide valid wallet status and transfer control values.");
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const owned=(await client.query("SELECT id,status FROM public.wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[walletId,req.user.id])).rows[0];
      if(!owned){await client.query("ROLLBACK");return fail(res,404,"Wallet not found.");}
      if(level===1&&status!==owned.status){await client.query("ROLLBACK");return fail(res,403,"Mode 1 can manage outgoing transfers only. Wallet freeze controls require Mode 2 or higher.");}
      if(level>=2)await client.query("UPDATE public.wallets SET status=$1,updated_at=now() WHERE id=$2 AND user_id=$3",[status,walletId,req.user.id]);
      await client.query("INSERT INTO public.wallet_controls(wallet_id,transfer_enabled) VALUES($1,$2) ON CONFLICT(wallet_id) DO UPDATE SET transfer_enabled=EXCLUDED.transfer_enabled,updated_at=now()",[walletId,transferEnabled]);
      await audit(client,req.user.id,"CUSTOMER_VAULT_WALLET_CONTROL","Wallet "+walletId+" status "+status+", transfers "+(transferEnabled?"enabled":"disabled")+".");
      await client.query("COMMIT");
      res.json({ok:true,wallet:{id:walletId,status:level>=2?status:owned.status},transferEnabled});
    }catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}
  }));
  router.post("/vault/modes/checkout",current,wrap(async(req,res)=>{
    await retireAbandonedModeCheckouts();
    await ensureAdminSettingsSchema();const policyRow=(await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];const policy=mergeAdminSettings(policyRow&&policyRow.settings);if(!policy.vault.modePurchases)return fail(res,403,"Vault Mode subscriptions are disabled by the administrator.");
    if(!req.session.vaultUnlockedAt||(Date.now()-req.session.vaultUnlockedAt>10*60*1000&&!(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil)))return fail(res,423,"Unlock your Private Vault before starting a subscription.");
    const mode=Number(req.body.mode),config=vaultModes[mode];const settings=await readAdminSettings();if(config)config.amount=settings.vaultPricing["mode"+mode];
    if(!config)return fail(res,400,"Choose a valid Vault Mode.");
    if(!policy.vault["mode"+mode])return fail(res,403,"This Vault Mode is unavailable.");
    if(!process.env.PAYSTACK_SECRET_KEY)return fail(res,503,"Paystack checkout is not configured yet. Add PAYSTACK_SECRET_KEY to the DUTSTAR Railway service variables.");
    const ref=reference()+"M"+mode;
    await pool.query("INSERT INTO public.vault_mode_subscriptions(user_id,mode,amount_kobo,paystack_reference,status) VALUES($1,$2,$3,$4,'pending')",[req.user.id,mode,config.amount,ref]);
    try{
      const origin=req.get("origin")||req.protocol+"://"+req.get("host");
      const response=await fetch("https://api.paystack.co/transaction/initialize",{method:"POST",headers:{"Authorization":"Bearer "+process.env.PAYSTACK_SECRET_KEY,"Content-Type":"application/json"},body:JSON.stringify({email:req.user.email,amount:config.amount,currency:"NGN",reference:ref,callback_url:origin+"/?vault_mode_payment=1",metadata:{user_id:String(req.user.id),mode,product:"DUTSTAR_PRIVATE_VAULT_MODE"}})});
      const payload=await response.json();
      if(!response.ok||!payload.status||!payload.data||!payload.data.authorization_url)throw new Error("Paystack could not initialize checkout.");
      res.json({authorizationUrl:payload.data.authorization_url,reference:ref});
    }catch(e){await pool.query("UPDATE public.vault_mode_subscriptions SET status='failed',updated_at=now() WHERE paystack_reference=$1",[ref]);throw e}
  }));
  router.post("/vault/modes/verify",current,wrap(async(req,res)=>{
    await retireAbandonedModeCheckouts();
    const ref=clean(req.body.reference,120);
    const row=(await pool.query("SELECT * FROM public.vault_mode_subscriptions WHERE paystack_reference=$1 AND user_id=$2",[ref,req.user.id])).rows[0];
    if(!row)return fail(res,404,"Checkout reference not found.");
    const payment=await verifyPaystack(ref);
    const activated=await activateModePayment(ref,payment);
    res.json({verified:activated,subscription:await activeVaultMode(req.user.id)});
  }));
  router.post("/paystack/webhook",wrap(async(req,res)=>{
    const signature=req.get("x-paystack-signature"),secret=process.env.PAYSTACK_SECRET_KEY;
    if(!secret||!signature||!req.rawBody)return fail(res,400,"Invalid webhook signature.");
    const expected=crypto.createHmac("sha512",secret).update(req.rawBody).digest("hex");
    const a=Buffer.from(signature),b=Buffer.from(expected);
    if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return fail(res,401,"Invalid webhook signature.");
    const event=req.body||{};
    if(event.event==="charge.success"&&event.data&&event.data.reference){
      const payment=await verifyPaystack(event.data.reference);
      await activateModePayment(event.data.reference,payment);
    }
    res.json({received:true});
  }));
  router.post("/admin/users/:id/vault-mode",current,admin,wrap(async(req,res)=>{
    const id=Number(req.params.id),mode=Number(req.body.mode),days=Number(req.body.durationDays),reason=clean(req.body.reason,300);
    if(!Number.isSafeInteger(id)||id<=0||!Number.isInteger(mode)||!vaultModes[mode])return fail(res,400,"Choose a valid account and Vault Mode.");
    if(!Number.isInteger(days)||days<1||days>3650)return fail(res,400,"Grant duration must be a whole number from 1 to 3650 days.");
    if(reason.length<5)return fail(res,400,"Enter an access grant reason (at least 5 characters).");
    const selfGrant=id===Number(req.user.id);
    const start=new Date(),end=new Date(start.getTime()+days*24*60*60*1000);
    const c=await pool.connect();
    try{
      await c.query("BEGIN");
      const target=(await c.query("SELECT id,role,status FROM public.users WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!target){await c.query("ROLLBACK");return fail(res,404,"Account not found.");}
      const isAdminAccount=["super_admin","staff_admin"].includes(target.role);
      if(selfGrant){
        if(!isAdminAccount){await c.query("ROLLBACK");return fail(res,403,"Self-service administrative grants are available only to your own admin account.");}
      }else if(target.role!=="customer"){
        await c.query("ROLLBACK");return fail(res,404,"Customer account not found.");
      }
      if(target.status!=="active"){await c.query("ROLLBACK");return fail(res,409,"Activate the account before granting Vault Mode access.");}
      await c.query("UPDATE public.vault_mode_subscriptions SET status='expired',updated_at=now() WHERE user_id=$1 AND status='pending' AND created_at<=now()-interval '5 minutes'",[id]);
      await c.query("UPDATE public.vault_mode_subscriptions SET status='revoked',updated_at=now() WHERE user_id=$1 AND status='active' AND expires_at>now()",[id]);
      await c.query("INSERT INTO public.vault_mode_subscriptions(user_id,mode,amount_kobo,status,starts_at,expires_at,granted_by,grant_reason) VALUES($1,$2,$3,'active',$4,$5,$6,$7)",[id,mode,vaultModes[mode].amount,start,end,req.user.id,reason]);
      await c.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,'VAULT_MODE_GRANTED',$2)",[req.user.id,(selfGrant?"Admin self-granted":"Granted")+" Mode "+mode+" to account "+id+" for "+days+" days. Validated account role, active status, mode, duration and reason. Reason: "+reason]);
      await c.query("COMMIT");
    }catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}
    res.json({ok:true,mode,name:vaultModes[mode].name,expiresAt:end,selfGrant});
  }));
  router.delete("/admin/users/:id/vault-mode",current,admin,wrap(async(req,res)=>{
    const id=Number(req.params.id),reason=clean(req.body&&req.body.reason,300);
    if(!Number.isSafeInteger(id)||id<=0||reason.length<5)return fail(res,400,"A valid customer ID and revocation reason are required.");
    await pool.query("UPDATE public.vault_mode_subscriptions SET status='revoked',updated_at=now() WHERE user_id=$1 AND status='active' AND expires_at>now()",[id]);
    await audit(pool,req.user.id,"VAULT_MODE_REVOKED","Revoked Vault Mode for customer "+id+". Reason: "+reason);
    res.json({ok:true});
  }));


  router.get("/international-transfers", current, wrap(async(req,res)=>{
    await internationalStatusSchemaReady;
    const rows=await pool.query("SELECT reference,source_currency,source_amount_cents,destination_currency,beneficiary_name,beneficiary_country,beneficiary_bank,beneficiary_account,swift_bic,iban,purpose,status,quoted_rate,fee_cents,recipient_amount_cents,admin_note,recipient_email,recipient_notification_status,created_at,updated_at FROM public.international_transfer_requests WHERE user_id=$1 ORDER BY id DESC LIMIT 100",[req.user.id]);
    res.json(rows.rows.map(r=>({...r,source_amount:money(r.source_amount_cents),fee:r.fee_cents==null?null:money(r.fee_cents),recipient_amount:r.recipient_amount_cents==null?null:money(r.recipient_amount_cents)})));
  }));
  router.get("/international-transfers/currencies",current,wrap(async(req,res)=>{
    try{res.json(await getInternationalCurrencies())}
    catch(error){console.error("International currency list unavailable:",error.message);return fail(res,503,"The destination currency list is temporarily unavailable. Try again shortly.");}
  }));
  router.get("/international-transfers/quote",current,wrap(async(req,res)=>{
    const from=clean(req.query.from,3).toUpperCase(),to=clean(req.query.to,3).toUpperCase(),amount=Number(req.query.amount);
    if(!currencies.includes(from)||!validAmount(amount))return fail(res,400,"Choose a supported origin wallet currency and enter a valid transfer amount.");
    try{const supported=await getInternationalCurrencies();if(!supported.some(item=>item.code===to))return fail(res,400,"Choose a destination currency supported by Frankfurter.");}
    catch(error){console.error("International currency list unavailable:",error.message);return fail(res,503,"The destination currency list is temporarily unavailable.");}
    let fx;try{fx=await internationalFxRate(from,to)}catch(error){console.error("International FX quote unavailable:",error.message);return fail(res,503,"The exchange-rate service is temporarily unavailable. Try again shortly.");}
    const recipientAmount=Number((amount*fx.rate).toFixed(2));
    res.json({fromCurrency:from,toCurrency:to,sourceAmount:Number(amount.toFixed(2)),recipientAmount,rate:fx.rate,rateDate:fx.date,source:fx.source});
  }));
  router.post("/international-transfers", current, wrap(async(req,res)=>{
    const p=await readAdminSettings();if(!p.vault.modeTransfer)return fail(res,403,"Vault MODE international transfers are disabled by the administrator.");
    await internationalStatusSchemaReady;
    await pool.query("ALTER TABLE public.international_transfer_requests ADD COLUMN IF NOT EXISTS sender_name text");
    const activeMode=await activeVaultMode(req.user.id);
    if(!activeMode)return fail(res,403,"An active Vault Mode (Mode 1–4) is required for international transfers.");
    const sc=clean(req.body.sourceCurrency,3).toUpperCase(),dc=clean(req.body.destinationCurrency,3).toUpperCase(),amount=req.body.amount;
    const name=clean(req.body.beneficiaryName,120),country=clean(req.body.country,80),bank=clean(req.body.bankName,120);
    const account=clean(req.body.accountNumber,34).replace(/\s/g,""),swift=clean(req.body.swiftBic,11).toUpperCase();
    const iban=clean(req.body.iban,34).replace(/\s/g,"").toUpperCase(),purpose=clean(req.body.purpose,160);
    const recipientEmail=String(req.body.recipientEmail||"").trim().toLowerCase();
    // Custom sender names are available to administrators and customers with an active MODE 2–4 subscription.
    const adminCanSetSenderName=["super_admin","staff_admin"].includes(req.user.role);
    const customSenderNameAllowed=adminCanSetSenderName||[2,3,4].includes(Number(activeMode.mode));
    const customSenderName=customSenderNameAllowed?clean(req.body.senderName,120):"";
    const senderName=customSenderName||clean(req.user.name,120)||"DUTSTAR customer";
    if(recipientEmail&&![3,4].includes(Number(activeMode.mode)))return fail(res,403,"Recipient email notifications are restricted to active Vault Mode 3 or Mode 4.");
    if(recipientEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail))return fail(res,400,"Enter a valid recipient email address.");
    if(!currencies.includes(sc)||!validAmount(amount))return fail(res,400,"Choose a valid origin wallet currency and enter a valid transfer amount.");
    try{const supported=await getInternationalCurrencies();if(!supported.some(item=>item.code===dc))return fail(res,400,"Choose a destination currency supported by Frankfurter.");}
    catch(error){console.error("International currency list unavailable:",error.message);return fail(res,503,"The destination currency list is temporarily unavailable.");}
    // Calculate the selected origin-to-destination currency conversion on the server.
    let fx;try{fx=await internationalFxRate(sc,dc)}catch(error){console.error("International transfer FX calculation failed:",error.message);return fail(res,503,"The exchange-rate service is unavailable. The transfer record was not created.");}
    const value=toCents(amount),recipientAmountCents=toCents(Number((Number(amount)*fx.rate).toFixed(2))),ref=reference();
    await tx(async db=>{
      if(customSenderName&&!adminCanSetSenderName){
        const freshSenderMode=(await db.query("SELECT mode FROM public.vault_mode_subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=now() AND expires_at>now() ORDER BY mode DESC,expires_at DESC LIMIT 1 FOR SHARE",[req.user.id])).rows[0];
        if(!freshSenderMode||![2,3,4].includes(Number(freshSenderMode.mode)))throw new Error("SENDER_NAME_MODE_REQUIRED");
      }
      if(recipientEmail){
        const freshMode=(await db.query("SELECT mode FROM public.vault_mode_subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=now() AND expires_at>now() ORDER BY mode DESC,expires_at DESC LIMIT 1 FOR SHARE",[req.user.id])).rows[0];
        if(!freshMode||![3,4].includes(Number(freshMode.mode)))throw new Error("RECIPIENT_EMAIL_MODE_REQUIRED");
      }
      if(await activeRestriction(db,req.user.id,"transfers"))throw new Error("TRANSFER_RESTRICTED");
      const wallet=await getWallet(db,req.user.id,sc,true);
      if(!wallet||wallet.status!=="active"||!wallet.transfer_enabled)throw new Error("SOURCE_WALLET_DISABLED");
      if(Number(wallet.balance_cents)<value)throw new Error("INSUFFICIENT_BALANCE");
      const prefs=(await db.query("SELECT require_vault_for_transfer FROM public.vault_preferences WHERE user_id=$1",[req.user.id])).rows[0];
      if(prefs&&prefs.require_vault_for_transfer&&(!req.session.vaultUnlockedAt||Date.now()-req.session.vaultUnlockedAt>600000))throw new Error("VAULT_LOCKED");
      const creds=(await db.query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
      if(!creds||!creds.transaction_pin_hash)throw new Error("PIN_NOT_CONFIGURED");const pin=String(req.body.transactionPin||"");if(!/^[0-9]{4}$/.test(pin))throw new Error("PIN_REQUIRED");if(!(await bcrypt.compare(pin,creds.transaction_pin_hash)))throw new Error("PIN_INVALID");
      const system=(await db.query("SELECT id FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[sc])).rows[0];
      if(!system)throw new Error("SYSTEM_LEDGER_UNAVAILABLE");
      const debit=await db.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2 AND balance_cents >= $1",[value,wallet.id]);
      if(debit.rowCount!==1)throw new Error("INSUFFICIENT_BALANCE");
      await db.query("UPDATE public.system_wallets SET balance_cents=balance_cents+$1 WHERE id=$2",[value,system.id]);
      const description="International transfer to "+name+" · "+country+" · recipient "+money(recipientAmountCents)+" "+dc;
      const metadata={channel:"dutstar_internal_sandbox_ledger",sandbox:true,external_settlement:false,transfer_reference:ref,direction:"debit",destination_country:country,destination_currency:dc,recipient_amount_cents:String(recipientAmountCents),fx_rate:String(fx.rate),fx_rate_date:fx.date,fx_source:fx.source};
      const transaction=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,NULL,$3,$4,'international_transfer','completed',$5,$2,$6) RETURNING id",[ref,req.user.id,sc,value,description,JSON.stringify(metadata)])).rows[0];
      await addPosting(db,transaction.id,wallet.id,null,"debit",value);
      await addPosting(db,transaction.id,null,system.id,"credit",value);
      await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,$3)",[transaction.id,req.user.id,"International transfer debit posted to DUTSTAR internal sandbox ledger. No external settlement."]);
      await db.query("INSERT INTO public.international_transfer_requests(reference,user_id,source_currency,source_amount_cents,destination_currency,beneficiary_name,beneficiary_country,beneficiary_bank,beneficiary_account,swift_bic,iban,purpose,status,quoted_rate,recipient_amount_cents,admin_note,recipient_email,recipient_notification_status,sender_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'completed',$13,$14,$15,$16,$17,$18)",[ref,req.user.id,sc,value,dc,name,country,bank,account,swift,iban||null,purpose,fx.rate,recipientAmountCents,"Completed in DUTSTAR internal sandbox: source wallet debited and transaction history recorded. FX rate date "+fx.date+". No external bank settlement.",recipientEmail||null,recipientEmail?"pending":"not_requested",senderName]);
      await audit(db,req.user.id,"INTERNATIONAL_TRANSFER_DEBITED","Request "+ref+": debited "+money(value)+" "+sc+"; recipient amount "+money(recipientAmountCents)+" "+dc+" at "+fx.rate+" ("+fx.source+", "+fx.date+"). Internal sandbox only; no external settlement.");
    });
    let notificationStatus=recipientEmail?"not_configured":"not_requested";
    if(recipientEmail){
      const apiKey=process.env.RESEND_API_KEY,from=process.env.TRANSFER_FROM_EMAIL||process.env.RESEND_FROM_EMAIL;
      const senderPrefs=(await pool.query("SELECT transfer_email_status,transfer_email_subject,transfer_email_message FROM public.vault_preferences WHERE user_id=$1",[req.user.id])).rows[0]||{};
      const senderTransferStatus=senderPrefs.transfer_email_status||"completed";
      const emailStatusLabel=({completed:"Completed",pending:"Pending",failed:"Failed",rejected:"Rejected"})[senderTransferStatus]||"Completed";
      const templateValues={sender_name:senderName,recipient_name:name,reference:ref,destination:country,bank,amount:money(recipientAmountCents),currency:dc,status:emailStatusLabel};
      const renderTemplate=(value)=>String(value||"").replace(/\{(sender_name|recipient_name|reference|destination|bank|amount|currency|status)\}/g,(_,key)=>String(templateValues[key]||""));
      const customSubject=renderTemplate(senderPrefs.transfer_email_subject).slice(0,160);
      const customMessage=renderTemplate(senderPrefs.transfer_email_message).slice(0,1200);
      if(apiKey&&from){
        try{
          const localized=await translateTransferNotification(country,{
            reference:ref,sender:senderName,
            subject:customSubject||("DUTSTAR transfer notification · "+ref),
            heading:"DUTSTAR BANK transfer notification",
            intro:"A transfer instruction has been recorded for you by "+senderName+".",
            referenceLabel:"Reference",recipientLabel:"Recipient",destinationLabel:"Destination",
            bankLabel:"Beneficiary bank",amountLabel:"Amount",statusLabel:"Status",
            help:"Need help with this transfer?",cta:"Support & inquiries",
            noAccount:"No DUTSTAR account or sign-in is required.",
            disclaimer:"",
            customMessage
          });
          const globalEmailSettings=await readAdminSettings(),transferBrand=(globalEmailSettings.emailTemplates.transfer?.enabled===false?{}:globalEmailSettings.emailTemplates.transfer)||{};const transferBody=String(transferBrand.body||"{{status}}").replace(/\{\{(sender_name|recipient_name|reference|destination|bank|amount|currency|status)\}\}/g,(_,key)=>String(templateValues[key]||""));const rtl=["ar","fa","he","ur"].includes(localized.language);
          const emailHtml="<div lang='"+escapeHtml(localized.language)+"' dir='"+(rtl?"rtl":"ltr")+"' style='font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#20364b;text-align:"+(rtl?"right":"left")+";background:"+(transferBrand.background||"#f3f6fa")+"'><div style='background:#102b4e;color:#fff;padding:22px;border-bottom:4px solid "+(transferBrand.accent||"#c8a65a")+"'><strong>"+escapeHtml(transferBrand.bannerTitle||"DUTSTAR BANK")+"</strong><div>"+escapeHtml(transferBrand.bannerSubtitle||"International transfer notification")+"</div></div><h2>"+escapeHtml(transferBrand.heading||localized.heading)+"</h2><p>"+escapeHtml(transferBrand.enabled?transferBody:localized.intro)+"</p>"+(localized.customMessage?"<p style='white-space:pre-wrap'>"+escapeHtml(localized.customMessage)+"</p>":"")+"<table cellpadding='8' cellspacing='0' style='border-collapse:collapse;width:100%'><tr><td>"+escapeHtml(localized.referenceLabel)+"</td><td><b>"+escapeHtml(ref)+"</b></td></tr><tr><td>Sender</td><td><b>"+escapeHtml(senderName)+"</b></td></tr><tr><td>"+escapeHtml(localized.recipientLabel)+"</td><td>"+escapeHtml(name)+"</td></tr><tr><td>"+escapeHtml(localized.destinationLabel)+"</td><td>"+escapeHtml(country)+"</td></tr><tr><td>"+escapeHtml(localized.bankLabel)+"</td><td>"+escapeHtml(bank)+"</td></tr><tr><td>"+escapeHtml(localized.amountLabel)+"</td><td>"+escapeHtml(money(recipientAmountCents)+" "+dc)+"</td></tr><tr><td>"+escapeHtml(localized.statusLabel)+"</td><td><b>"+escapeHtml(emailStatusLabel)+"</b></td></tr></table><div style='margin:24px 0;padding:18px 20px;border-radius:12px;background:#edf4fc;border:1px solid #cbdcf0;text-align:center'><p style='margin:0 0 10px;color:#173b61;font-size:15px;font-weight:700'>"+escapeHtml(localized.help)+"</p><a href='https://dutstar.online/support?reference="+encodeURIComponent(ref)+"&amp;email="+encodeURIComponent(recipientEmail)+"' style='display:inline-block;background:#12345a;color:#fff;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:8px'>Support &amp; inquiries</a><p style='margin:10px 0 0;color:#5e7187;font-size:12px'>"+escapeHtml(localized.noAccount)+"</p></div></div>";
          const emailResponse=await fetch("https://api.resend.com/emails",{method:"POST",headers:{"Authorization":"Bearer "+apiKey,"Content-Type":"application/json"},body:JSON.stringify({from,to:[recipientEmail],subject:(transferBrand.enabled&&transferBrand.subject?renderTemplate(transferBrand.subject):null)||localized.subject||customSubject||("DUTSTAR transfer notification · "+ref),html:emailHtml})});
          if(!emailResponse.ok)throw new Error("Email provider returned HTTP "+emailResponse.status);
          notificationStatus="sent";
        }catch(emailError){console.error("International recipient notification failed:",emailError.message);notificationStatus="failed";}
      }
      await pool.query("UPDATE public.international_transfer_requests SET recipient_notification_status=$1,updated_at=now() WHERE reference=$2",[notificationStatus,ref]);
    }
    const notice=notificationStatus==="sent"?" Recipient notification email sent.":notificationStatus==="not_configured"?" Recipient email saved, but email delivery is not configured; set RESEND_API_KEY and RESEND_FROM_EMAIL in Railway.":notificationStatus==="failed"?" Recipient email saved, but delivery failed; check the email provider configuration and logs.":"";
    res.status(201).json({ok:true,reference:ref,status:"completed",senderName,completionScope:"dutstar_internal_sandbox",sourceCurrency:sc,sourceAmount:Number(amount),destinationCurrency:dc,recipientAmount:Number((recipientAmountCents/100).toFixed(2)),quotedRate:fx.rate,rateDate:fx.date,rateSource:fx.source,recipientEmail:recipientEmail||null,notificationStatus,message:"International transfer instruction recorded in DUTSTAR and the source wallet was debited. No external bank payment or settlement occurred."+notice});
  }));
  router.get("/admin/international-transfers",current,admin,wrap(async(req,res)=>{
    const rows=await pool.query("SELECT r.*,u.name AS customer_name,u.email AS customer_email FROM public.international_transfer_requests r JOIN public.users u ON u.id=r.user_id ORDER BY r.id DESC LIMIT 300");
    res.json(rows.rows.map(r=>({...r,source_amount:money(r.source_amount_cents),fee:r.fee_cents==null?null:money(r.fee_cents),recipient_amount:r.recipient_amount_cents==null?null:money(r.recipient_amount_cents)})));
  }));
  router.patch("/admin/international-transfers/:reference",current,admin,wrap(async(req,res)=>{
    const ref=clean(req.params.reference,80),status=clean(req.body.status,24),note=clean(req.body.note,500);
    if(!["quoted","approved","rejected"].includes(status)||note.length<5)return fail(res,400,"Choose quoted, approved or rejected and provide an operations note.");
    let rate=null,fee=null,recipient=null;
    if(status==="quoted"){rate=Number(req.body.rate);fee=Number(req.body.fee);recipient=Number(req.body.recipientAmount);if(!Number.isFinite(rate)||rate<=0||!Number.isFinite(fee)||fee<0||!Number.isFinite(recipient)||recipient<=0)return fail(res,400,"A valid reviewed FX rate, fee and recipient amount are required for a quote.");}
    const found=await tx(async db=>{
      const row=(await db.query("SELECT status FROM public.international_transfer_requests WHERE reference=$1 FOR UPDATE",[ref])).rows[0];
      if(!row)return false;
      if(["approved","rejected","cancelled"].includes(row.status))throw new Error("INTERNATIONAL_REQUEST_CLOSED");
      await db.query("UPDATE public.international_transfer_requests SET status=$1,quoted_rate=$2,fee_cents=$3,recipient_amount_cents=$4,admin_note=$5,reviewed_by=$6,reviewed_at=now(),updated_at=now() WHERE reference=$7",[status,rate,fee==null?null:toCents(fee),recipient==null?null:toCents(recipient),note,req.user.id,ref]);
      await audit(db,req.user.id,"INTERNATIONAL_TRANSFER_REVIEWED",ref+" set to "+status+". "+note+" No external settlement.");
      return true;
    });
    if(!found)return fail(res,404,"International transfer request not found.");
    res.json({ok:true,status,message:"Internal review status updated only; no external payment was initiated."});
  }));


  // Internal savings and investment ledger. No external provider or return is implied.
  router.get("/finance", current, wrap(async (req,res) => {
    const [accounts,entries,wallets]=await Promise.all([
      pool.query("SELECT id,account_type,name,currency,target_cents,target_date,balance_cents,status,created_at FROM public.finance_accounts WHERE user_id=$1 ORDER BY status,created_at DESC",[req.user.id]),
      pool.query("SELECT e.id,e.reference,e.account_id,e.entry_type,e.currency,e.amount_cents,e.description,e.created_at,a.name AS account_name,a.account_type FROM public.finance_entries e JOIN public.finance_accounts a ON a.id=e.account_id WHERE e.user_id=$1 ORDER BY e.id DESC LIMIT 30",[req.user.id]),
      pool.query("SELECT id,currency,balance_cents,status,COALESCE(c.transfer_enabled,true) AS transfer_enabled FROM public.wallets w LEFT JOIN public.wallet_controls c ON c.wallet_id=w.id WHERE user_id=$1 ORDER BY currency",[req.user.id])
    ]);
    res.json({
      accounts:accounts.rows.map(a=>({...a,target: a.target_cents==null?null:money(a.target_cents),balance:money(a.balance_cents)})),
      entries:entries.rows.map(e=>({...e,amount:money(e.amount_cents)})),
      wallets:wallets.rows.map(w=>({...w,balance:money(w.balance_cents)}))
    });
  }));
  router.post("/finance/accounts", current, wrap(async (req,res) => {
    const type=clean(req.body.accountType,16),name=clean(req.body.name,80),currency=clean(req.body.currency,3).toUpperCase();
    const target=req.body.targetAmount==null||req.body.targetAmount===""?null:req.body.targetAmount;
    const targetDate=clean(req.body.targetDate,10)||null;
    if(!["savings","investment"].includes(type)||name.length<2||!currencies.includes(currency))return fail(res,400,"Enter a name, type and supported currency.");
    if(target!==null&&!validAmount(target))return fail(res,400,"Enter a valid savings target.");
    if(targetDate&&!/^\d{4}-\d{2}-\d{2}$/.test(targetDate))return fail(res,400,"Choose a valid target date.");
    const row=(await pool.query("INSERT INTO public.finance_accounts(user_id,account_type,name,currency,target_cents,target_date) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,account_type,name,currency,target_cents,target_date,balance_cents,status,created_at",[req.user.id,type,name,currency,target===null?null:toCents(target),targetDate])).rows[0];
    await audit(pool,req.user.id,"FINANCE_ACCOUNT_CREATED",type+" account "+name+" · "+currency);
    res.status(201).json({ok:true,account:{...row,target:row.target_cents==null?null:money(row.target_cents),balance:money(row.balance_cents)},message:type==="savings"?"Savings goal created.":"Investment allocation created."});
  }));
  const financeMove=async(req,res,direction)=>{
    const accountId=Number(req.params.id),amount=req.body.amount,pin=String(req.body.transactionPin||"");
    if(!Number.isSafeInteger(accountId)||accountId<=0||!validAmount(amount))return fail(res,400,"Enter a valid amount.");
    if(!/^[0-9]{4}$/.test(pin))return fail(res,428,"Enter your four-digit transaction PIN.");
    const value=toCents(amount),ref=reference();
    try{
      await tx(async db=>{
        if(await activeRestriction(db,req.user.id,"wallet_access"))throw new Error("FINANCE_RESTRICTED");
        const account=(await db.query("SELECT * FROM public.finance_accounts WHERE id=$1 AND user_id=$2 AND status='active' FOR UPDATE",[accountId,req.user.id])).rows[0];
        if(!account)throw new Error("FINANCE_ACCOUNT_NOT_FOUND");
        const wallet=await getWallet(db,req.user.id,account.currency,true);
        if(!wallet||wallet.status!=="active")throw new Error("FINANCE_WALLET_UNAVAILABLE");
        if(direction==="contribution"){
          if(await activeRestriction(db,req.user.id,"transfers"))throw new Error("TRANSFER_RESTRICTED");
          if(!wallet.transfer_enabled)throw new Error("SOURCE_WALLET_DISABLED");
          const daily=(await db.query("SELECT COALESCE((SELECT SUM(amount_cents) FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type IN ('internal_transfer','bill_payment','international_transfer') AND created_at>=date_trunc('day',now())),0)+COALESCE((SELECT SUM(amount_cents) FROM public.finance_entries WHERE user_id=$1 AND currency=$2 AND entry_type='contribution' AND created_at>=date_trunc('day',now())),0) AS total",[req.user.id,account.currency])).rows[0].total;
          const monthly=(await db.query("SELECT COALESCE((SELECT SUM(amount_cents) FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type IN ('internal_transfer','bill_payment','international_transfer') AND created_at>=date_trunc('month',now())),0)+COALESCE((SELECT SUM(amount_cents) FROM public.finance_entries WHERE user_id=$1 AND currency=$2 AND entry_type='contribution' AND created_at>=date_trunc('month',now())),0) AS total",[req.user.id,account.currency])).rows[0].total;
          if(wallet.daily_limit_cents!=null&&Number(daily)+value>Number(wallet.daily_limit_cents))throw new Error("DAILY_LIMIT");
          if(wallet.monthly_limit_cents!=null&&Number(monthly)+value>Number(wallet.monthly_limit_cents))throw new Error("MONTHLY_LIMIT");
          const prefs=(await db.query("SELECT require_vault_for_transfer FROM public.vault_preferences WHERE user_id=$1",[req.user.id])).rows[0];
          if(prefs&&prefs.require_vault_for_transfer&&(!req.session.vaultUnlockedAt||Date.now()-req.session.vaultUnlockedAt>600000))throw new Error("VAULT_LOCKED");
        }
        const creds=(await db.query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
        if(!creds||!creds.transaction_pin_hash)throw new Error("PIN_NOT_CONFIGURED");
        if(!(await bcrypt.compare(pin,creds.transaction_pin_hash)))throw new Error("PIN_INVALID");
        if(direction==="contribution"){
          const debit=await db.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2 AND balance_cents >= $1",[value,wallet.id]);
          if(debit.rowCount!==1)throw new Error("INSUFFICIENT_BALANCE");
          await db.query("UPDATE public.finance_accounts SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[value,account.id]);
        }else{
          const debit=await db.query("UPDATE public.finance_accounts SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2 AND balance_cents >= $1",[value,account.id]);
          if(debit.rowCount!==1)throw new Error("FINANCE_INSUFFICIENT_BALANCE");
          await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[value,wallet.id]);
        }
        await db.query("INSERT INTO public.finance_entries(user_id,account_id,wallet_id,reference,entry_type,currency,amount_cents,description,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",[req.user.id,account.id,wallet.id,ref,direction,account.currency,value,(direction==="contribution"?"Added to ":"Withdrawn from ")+account.name,JSON.stringify({channel:"dutstar_internal_ledger",external_settlement:false,investment_execution:false})]);
        await audit(db,req.user.id,direction==="contribution"?"FINANCE_CONTRIBUTION":"FINANCE_WITHDRAWAL",account.name+" · "+money(value)+" "+account.currency+" · "+ref+" · internal ledger only");
        await db.query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"wallet",direction==="contribution"?"Funds added":"Funds withdrawn",(direction==="contribution"?"Added ":"Withdrew ")+money(value)+" "+account.currency+" "+(direction==="contribution"?"to ":"from ")+account.name+".",JSON.stringify({reference:ref,accountId:account.id,amount:money(value),currency:account.currency})]);
      });
      res.json({ok:true,reference:ref,message:direction==="contribution"?"Funds added to your DUTSTAR account.":"Funds returned to your DUTSTAR wallet.",externalSettlement:false});
    }catch(e){
      const errors={FINANCE_RESTRICTED:[403,"Wallet access is restricted on this account."],TRANSFER_RESTRICTED:[403,"Transfers are restricted on this account."],FINANCE_ACCOUNT_NOT_FOUND:[404,"Savings or investment account not found."],FINANCE_WALLET_UNAVAILABLE:[403,"The matching currency wallet is unavailable."],SOURCE_WALLET_DISABLED:[403,"Transfers are disabled for this wallet."],DAILY_LIMIT:[400,"This contribution exceeds your daily wallet limit."],MONTHLY_LIMIT:[400,"This contribution exceeds your monthly wallet limit."],INSUFFICIENT_BALANCE:[400,"Insufficient wallet balance."],FINANCE_INSUFFICIENT_BALANCE:[400,"Insufficient available balance in this account."],VAULT_LOCKED:[423,"Unlock your Private Vault before adding funds."],PIN_NOT_CONFIGURED:[428,"Set up a transaction PIN in Dashboard Settings before continuing."],PIN_INVALID:[401,"The transaction PIN is incorrect."]};
      if(errors[e.message])return fail(res,errors[e.message][0],errors[e.message][1]);
      throw e;
    }
  };
  router.post("/finance/accounts/:id/contribute",current,wrap(async(req,res)=>financeMove(req,res,"contribution")));
  router.post("/finance/accounts/:id/withdraw",current,wrap(async(req,res)=>financeMove(req,res,"withdrawal")));

  return router;
};
");
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS wallets_card_number_uq ON public.wallets(card_number)");
  };

  router.get("/dashboard", current, wrap(async (req, res) => {
    await ensureWalletAccountNumbers();
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_avatar_key text");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_photo_data text");
    const [wallets, transactions, profile] = await Promise.all([
      pool.query("SELECT w.id,w.account_no,w.currency,w.balance_cents,w.status,w.daily_limit_cents,w.monthly_limit_cents,COALESCE(c.transfer_enabled,true) AS transfer_enabled FROM public.wallets w LEFT JOIN public.wallet_controls c ON c.wallet_id=w.id WHERE w.user_id=$1 ORDER BY w.currency", [req.user.id]),
      pool.query(txRow + " WHERE t.from_user_id=$1 OR t.to_user_id=$1 ORDER BY t.id DESC LIMIT 20", [req.user.id]),
      pool.query("SELECT phone,city,state,country,occupation,profile_avatar_key,profile_photo_data FROM public.customer_profiles WHERE user_id=$1", [req.user.id])
    ]);
    res.json({
      user: { id:req.user.id,name:req.user.name,email:req.user.email,role:req.user.role,status:req.user.status,accountNo:req.user.account_no,profileAvatarKey:profile.rows[0]?.profile_avatar_key||"default",profilePhotoData:profile.rows[0]?.profile_photo_data||null },
      wallets: wallets.rows.map(w => Object.assign({}, w, { balance:money(w.balance_cents), dailyLimit:w.daily_limit_cents == null ? null : money(w.daily_limit_cents), monthlyLimit:w.monthly_limit_cents == null ? null : money(w.monthly_limit_cents) })),
      transactions: transactions.rows.map(formatTx),
      profile: profile.rows[0] || {}
    });
  }));

  router.get("/notifications", current, wrap(async (req,res) => {
    const [items,unread,prefs] = await Promise.all([
      pool.query("SELECT id,category,title,body,data,read_at,created_at FROM public.user_notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",[req.user.id]),
      pool.query("SELECT count(*)::int AS count FROM public.user_notifications WHERE user_id=$1 AND read_at IS NULL",[req.user.id]),
      pool.query("SELECT preferences FROM public.user_notification_preferences WHERE user_id=$1",[req.user.id])
    ]);
    res.json({notifications:items.rows,unreadCount:unread.rows[0]?.count||0,preferences:prefs.rows[0]?.preferences||{transactions:true,wallets:true,security:true,account:true,announcements:true}});
  }));
  router.put("/notifications/preferences", current, wrap(async(req,res)=>{
    const allowed=["transactions","wallets","security","account","announcements","pushEnabled","push_transactions","push_wallets","push_security","push_account","push_announcements"], input=req.body.preferences||{};
    const preferences={};
    for(const key of allowed) preferences[key]=typeof input[key]==="boolean"?input[key]:(key==="pushEnabled"?false:true);
    await pool.query("INSERT INTO public.user_notification_preferences(user_id,preferences,updated_at) VALUES($1,$2::jsonb,now()) ON CONFLICT(user_id) DO UPDATE SET preferences=EXCLUDED.preferences,updated_at=now()",[req.user.id,JSON.stringify(preferences)]);
    res.json({ok:true,preferences});
  }));
  router.post("/notifications/read-all", current, wrap(async(req,res)=>{
    await pool.query("UPDATE public.user_notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL",[req.user.id]);
    res.json({ok:true});
  }));
  router.delete("/notifications", current, wrap(async(req,res)=>{
    const result=await pool.query("DELETE FROM public.user_notifications WHERE user_id=$1",[req.user.id]);
    res.json({ok:true,deletedCount:result.rowCount||0});
  }));
  router.delete("/notifications/:id", current, wrap(async(req,res)=>{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<=0)return fail(res,400,"Invalid notification.");
    const result=await pool.query("DELETE FROM public.user_notifications WHERE id=$1 AND user_id=$2",[id,req.user.id]);
    if(!result.rowCount)return fail(res,404,"Notification not found.");
    res.json({ok:true});
  }));
  router.post("/notifications/:id/read", current, wrap(async(req,res)=>{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<=0)return fail(res,400,"Invalid notification.");
    await pool.query("UPDATE public.user_notifications SET read_at=COALESCE(read_at,now()) WHERE id=$1 AND user_id=$2",[id,req.user.id]);
    res.json({ok:true});
  }));

  router.get("/profile", current, wrap(async (req, res) => {
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_photo_data text");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_avatar_key text");
    const r = await pool.query("SELECT u.name,u.email,u.account_no,u.created_at,p.phone,p.date_of_birth,p.address_line,p.city,p.state,p.country,p.postal_code,p.occupation,p.username,p.profile_photo_data,p.profile_avatar_key FROM public.users u LEFT JOIN public.customer_profiles p ON p.user_id=u.id WHERE u.id=$1", [req.user.id]);
    res.json(r.rows[0]);
  }));

  router.put("/profile/username", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.usernameSetup)return fail(res,403,"Username self-service setup is disabled by the administrator.");
    const username=clean(req.body.username,24).toLowerCase();
    if(!/^[a-z0-9_]{6,12}$/.test(username)) return fail(res,400,"Username must be 6–12 characters and use only letters, numbers and underscores.");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS username text");
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS customer_profiles_username_lower_uq ON public.customer_profiles (lower(username))");
    const existing=await pool.query("SELECT username FROM public.customer_profiles WHERE user_id=$1",[req.user.id]);
    if(existing.rows[0]?.username) return fail(res,409,"Your username is already set and cannot be changed here.");
    const duplicate=await pool.query("SELECT 1 FROM public.customer_profiles WHERE lower(username)=$1 AND user_id<>$2 LIMIT 1",[username,req.user.id]);
    if(duplicate.rowCount) return fail(res,409,"That username is already in use. Choose another.");
    try {
      const saved=await pool.query("INSERT INTO public.customer_profiles(user_id,username,updated_at) VALUES($1,$2,now()) ON CONFLICT(user_id) DO UPDATE SET username=EXCLUDED.username,updated_at=now() WHERE public.customer_profiles.username IS NULL RETURNING username",[req.user.id,username]);
      if(!saved.rowCount) return fail(res,409,"Your username is already set and cannot be changed here.");
    } catch(error) {
      if(error.code==="23505") return fail(res,409,"That username is already in use. Choose another.");
      throw error;
    }
    await audit(pool,req.user.id,"CUSTOMER_USERNAME_SET","Customer set their username from profile settings.");
    res.json({ok:true,username,message:"Username saved. You can now sign in with your username and password."});
  }));
  router.put("/profile/photo", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.profileEdits||!p.permissions.profilePhoto)return fail(res,403,"Profile photo changes are disabled by the administrator.");
    const photo=typeof req.body.photo==="string"?req.body.photo:"";
    if(photo.length>1400000||!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(photo))return fail(res,400,"Choose a valid JPG, PNG or WebP image under 1 MB.");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_photo_data text");
    await pool.query("INSERT INTO public.customer_profiles(user_id,profile_photo_data,updated_at) VALUES($1,$2,now()) ON CONFLICT(user_id) DO UPDATE SET profile_photo_data=EXCLUDED.profile_photo_data,updated_at=now()",[req.user.id,photo]);
    await audit(pool,req.user.id,"CUSTOMER_PROFILE_PHOTO_UPDATED","Customer updated own profile photo.");
    res.json({ok:true,message:"Profile photo updated."});
  }));

  router.put("/profile/avatar", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.profileEdits||!p.permissions.profilePhoto)return fail(res,403,"Profile avatar changes are disabled by the administrator.");
    const avatar=String(req.body.avatar||"");
    const allowed=new Set(["default","person","person2","person3","professional","star","shield","globe","leaf","crown","bolt","moon"]);
    if(!allowed.has(avatar))return fail(res,400,"Choose an avatar from the available gallery.");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS profile_avatar_key text");
    await pool.query("INSERT INTO public.customer_profiles(user_id,profile_avatar_key,profile_photo_data,updated_at) VALUES($1,$2,NULL,now()) ON CONFLICT(user_id) DO UPDATE SET profile_avatar_key=EXCLUDED.profile_avatar_key,profile_photo_data=NULL,updated_at=now()",[req.user.id,avatar]);
    await audit(pool,req.user.id,"CUSTOMER_PROFILE_AVATAR_UPDATED","Customer selected a profile avatar.");
    res.json({ok:true,message:"Profile avatar saved."});
  }));

router.put("/profile", current, wrap(async (req, res) => {
    await ensureAdminSettingsSchema();const policyRow=(await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];const policy=mergeAdminSettings(policyRow&&policyRow.settings);if(!policy.permissions.customerSelfService||!policy.permissions.profileEdits)return fail(res,403,"Customer profile self-service editing is disabled. Contact an administrator.");
    const fields={phone:policy.profile.editPhone?clean(req.body.phone,30):undefined,date_of_birth:policy.profile.editDateOfBirth?(req.body.dateOfBirth||null):undefined,address_line:policy.profile.editAddress?clean(req.body.addressLine,160):undefined,city:policy.profile.editAddress?clean(req.body.city,80):undefined,state:policy.profile.editAddress?clean(req.body.state,80):undefined,country:policy.profile.editCountry?clean(req.body.country||"Nigeria",80):undefined,postal_code:policy.profile.editAddress?clean(req.body.postalCode,20):undefined,occupation:policy.profile.editOccupation?clean(req.body.occupation,100):undefined};
    if(fields.date_of_birth&&!/^\d{4}-\d{2}-\d{2}$/.test(fields.date_of_birth))return fail(res,400,"Date of birth must use YYYY-MM-DD.");
    await tx(async db=>{
      const existing=(await db.query("SELECT phone,date_of_birth,address_line,city,state,country,postal_code,occupation FROM public.customer_profiles WHERE user_id=$1",[req.user.id])).rows[0]||{};for(const key of Object.keys(fields))if(fields[key]===undefined)fields[key]=existing[key]??null;await db.query("INSERT INTO public.customer_profiles(user_id,phone,date_of_birth,address_line,city,state,country,postal_code,occupation,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()) ON CONFLICT(user_id) DO UPDATE SET phone=EXCLUDED.phone,date_of_birth=EXCLUDED.date_of_birth,address_line=EXCLUDED.address_line,city=EXCLUDED.city,state=EXCLUDED.state,country=EXCLUDED.country,postal_code=EXCLUDED.postal_code,occupation=EXCLUDED.occupation,updated_at=now()",[req.user.id,fields.phone,fields.date_of_birth,fields.address_line,fields.city,fields.state,fields.country,fields.postal_code,fields.occupation]);
      await audit(db,req.user.id,"CUSTOMER_PROFILE_UPDATED","Customer updated contact details; full name is administrator-managed.");
      await db.query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"account","Profile updated","Your customer profile details were successfully updated.","{}"]);
    });
    res.json({ok:true,message:"Profile details saved. Full name changes require administrator assistance."});
  }));

  router.post("/transfer", current, wrap(async (req, res) => {
    const account = clean(req.body.accountNo, 24).toUpperCase();
    const currency = clean(req.body.currency, 3).toUpperCase();
    const amount = req.body.amount;
    const description = clean(req.body.description, 120);
    if (!/^DS[0-9]{10}$/.test(account) || !currencies.includes(currency) || !validAmount(amount)) return fail(res, 400, "Enter a valid recipient account, currency and amount.");
    const value = toCents(amount);
    const ref = reference();
    try {
      await tx(async db => {
        const restrictions = await activeRestriction(db, req.user.id, "transfers");
        if (restrictions) throw new Error("TRANSFER_RESTRICTED");
        const recipient = (await db.query("SELECT id,account_no,status FROM public.users WHERE account_no=$1", [account])).rows[0];
        if (!recipient || recipient.status !== "active") throw new Error("RECIPIENT_UNAVAILABLE");
        if (recipient.id === req.user.id) throw new Error("SELF_TRANSFER");
        const ids = [req.user.id, recipient.id].sort((a,b) => Number(a)-Number(b));
        await db.query("SELECT id FROM public.users WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE", [ids]);
        const source = await getWallet(db, req.user.id, currency, true);
        const target = await getWallet(db, recipient.id, currency, true);
        if (!source || !target || source.status !== "active" || target.status !== "active" || !source.transfer_enabled) throw new Error("SOURCE_WALLET_DISABLED");
        const vaultPrefs = (await db.query("SELECT require_vault_for_transfer FROM public.vault_preferences WHERE user_id=$1",[req.user.id])).rows[0];
        if (vaultPrefs && vaultPrefs.require_vault_for_transfer && (!req.session.vaultUnlockedAt || (Date.now()-req.session.vaultUnlockedAt > 10*60*1000 && !(req.session.vaultRememberUntil && Date.now() <= req.session.vaultRememberUntil)))) throw new Error("VAULT_LOCKED");
        const credentials = (await db.query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
        if (!credentials || !credentials.transaction_pin_hash) throw new Error("PIN_NOT_CONFIGURED");
        const pin = String(req.body.transactionPin || "");
        if (!/^[0-9]{4}$/.test(pin)) throw new Error("PIN_REQUIRED");
        if (!(await bcrypt.compare(pin,credentials.transaction_pin_hash))) throw new Error("PIN_INVALID");
        if (source.balance_cents < value) throw new Error("INSUFFICIENT_BALANCE");
        const daily = (await db.query("SELECT COALESCE(SUM(amount_cents),0) AS total FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type='internal_transfer' AND created_at >= date_trunc('day',now())", [req.user.id,currency])).rows[0].total;
        if (source.daily_limit_cents != null && Number(daily) + value > Number(source.daily_limit_cents)) throw new Error("DAILY_LIMIT");
        const monthly = (await db.query("SELECT COALESCE(SUM(amount_cents),0) AS total FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type='internal_transfer' AND created_at >= date_trunc('month',now())", [req.user.id,currency])).rows[0].total;
        if (source.monthly_limit_cents != null && Number(monthly) + value > Number(source.monthly_limit_cents)) throw new Error("MONTHLY_LIMIT");
        const debit = await db.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2 AND balance_cents >= $1", [value,source.id]);
        if (debit.rowCount !== 1) throw new Error("INSUFFICIENT_BALANCE");
        await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2", [value,target.id]);
        const inserted = await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,$3,$4,$5,'internal_transfer','completed',$6,$2,$7) RETURNING id", [ref,req.user.id,recipient.id,currency,value,description || "Internal DUTSTAR ledger transfer",JSON.stringify({channel:"internal_ledger",settlement:"none"})]);
        await addPosting(db,inserted.rows[0].id,source.id,null,"debit",value);
        await addPosting(db,inserted.rows[0].id,target.id,null,"credit",value);
        await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,'Internal ledger transfer posted')", [inserted.rows[0].id,req.user.id]);
        await audit(db,req.user.id,"INTERNAL_TRANSFER_POSTED",currency+" "+money(value)+" to "+account+" ref "+ref);
      });
      res.json({ ok:true, message:"Transfer recorded in your DUTSTAR account.", reference:ref, settlement:"internal_only" });
    } catch (e) {
      const errors = {TRANSFER_RESTRICTED:[403,"Transfers are restricted on this account."],RECIPIENT_UNAVAILABLE:[404,"Recipient account was not found or is inactive."],SELF_TRANSFER:[400,"You cannot transfer to your own account."],SOURCE_WALLET_DISABLED:[403,"This wallet is frozen or transfers are disabled."],INSUFFICIENT_BALANCE:[400,"Insufficient available balance."],DAILY_LIMIT:[400,"This transfer exceeds your configured daily wallet limit."],MONTHLY_LIMIT:[400,"This transfer exceeds your configured monthly wallet limit."],VAULT_LOCKED:[423,"Unlock your Private Vault before transferring."],PIN_REQUIRED:[428,"Enter your four-digit transaction PIN."],PIN_INVALID:[401,"The transaction PIN is incorrect."]};
      if (errors[e.message]) return fail(res,errors[e.message][0],errors[e.message][1]);
      throw e;
    }
  }));

  router.post("/bill-payments", current, wrap(async (req,res) => {
    const category=clean(req.body.category,30),currency=clean(req.body.currency,3).toUpperCase(),provider=clean(req.body.provider,100),customerReference=clean(req.body.customerReference,100),phone=clean(req.body.phone,24),amount=req.body.amount,pin=String(req.body.transactionPin||"");
    if(!["Electricity","Water","Waste","Internet","TV / Cable"].includes(category)||!currencies.includes(currency)||provider.length<2||customerReference.length<2||!validAmount(amount)||!/^\d{4}$/.test(pin))return fail(res,400,"Enter a valid bill category, provider, customer reference, amount and four-digit PIN.");
    const value=toCents(amount),ref=reference();
    try{
      await tx(async db=>{
        const restriction=await activeRestriction(db,req.user.id,"wallet_access");
        if(restriction)throw new Error("WALLET_RESTRICTED");
        const source=await getWallet(db,req.user.id,currency,true);
        if(!source||source.status!=="active"||!source.transfer_enabled)throw new Error("SOURCE_WALLET_DISABLED");
        const credentials=(await db.query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
        if(!credentials||!credentials.transaction_pin_hash)throw new Error("PIN_NOT_CONFIGURED");
        if(!(await bcrypt.compare(pin,credentials.transaction_pin_hash)))throw new Error("PIN_INVALID");
        if(Number(source.balance_cents)<value)throw new Error("INSUFFICIENT_BALANCE");
        const system=(await db.query("SELECT * FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[currency])).rows[0];
        if(!system)throw new Error("SYSTEM_WALLET_UNAVAILABLE");
        const daily=(await db.query("SELECT COALESCE(SUM(amount_cents),0) AS total FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type IN ('internal_transfer','bill_payment') AND created_at>=date_trunc('day',now())",[req.user.id,currency])).rows[0].total;
        if(source.daily_limit_cents!=null&&Number(daily)+value>Number(source.daily_limit_cents))throw new Error("DAILY_LIMIT");
        const monthly=(await db.query("SELECT COALESCE(SUM(amount_cents),0) AS total FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type IN ('internal_transfer','bill_payment') AND created_at>=date_trunc('month',now())",[req.user.id,currency])).rows[0].total;
        if(source.monthly_limit_cents!=null&&Number(monthly)+value>Number(source.monthly_limit_cents))throw new Error("MONTHLY_LIMIT");
        const debit=await db.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2 AND balance_cents>=$1",[value,source.id]);
        if(debit.rowCount!==1)throw new Error("INSUFFICIENT_BALANCE");
        await db.query("UPDATE public.system_wallets SET balance_cents=balance_cents+$1 WHERE id=$2",[value,system.id]);
        const description="Sandbox bill payment · "+category+" · "+provider+" · "+customerReference;
        const metadata={channel:"internal_ledger_sandbox",settlement:"none",external_settlement:false,bill:{category,provider,customer_reference:customerReference,phone:phone||null}};
        const inserted=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,NULL,$3,$4,'bill_payment','completed',$5,$2,$6) RETURNING id",[ref,req.user.id,currency,value,description,JSON.stringify(metadata)])).rows[0];
        await addPosting(db,inserted.id,source.id,null,"debit",value);
        await addPosting(db,inserted.id,null,system.id,"credit",value);
        await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,'Bill-payment sandbox ledger entry recorded; no external biller contacted or paid.')",[inserted.id,req.user.id]);
        await audit(db,req.user.id,"BILL_PAYMENT_SANDBOX_POSTED",currency+" "+money(value)+" "+category+" "+provider+" ref "+ref+"; external settlement=false.");
        await db.query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"transaction","Bill-payment record created","Your "+category+" payment record was created in DUTSTAR. The service provider has not been paid.",JSON.stringify({reference:ref,amount:money(value),currency})]);
      });
      res.status(201).json({ok:true,reference:ref,status:"completed",settlement:"internal_only",message:"Bill payment record created in DUTSTAR. The service provider has not been paid and the service account has not been credited."});
    }catch(e){
      const errors={WALLET_RESTRICTED:[403,"Wallet access is restricted on this account."],SOURCE_WALLET_DISABLED:[403,"The selected wallet is disabled or unavailable."],PIN_NOT_CONFIGURED:[428,"Set up your transaction PIN in Dashboard Settings before paying bills."],PIN_INVALID:[401,"The transaction PIN is incorrect."],INSUFFICIENT_BALANCE:[400,"Insufficient available balance."],SYSTEM_WALLET_UNAVAILABLE:[503,"The internal ledger wallet for this currency is unavailable."],DAILY_LIMIT:[400,"This payment exceeds your configured daily wallet limit."],MONTHLY_LIMIT:[400,"This payment exceeds your configured monthly wallet limit."]};
      if(errors[e.message])return fail(res,errors[e.message][0],errors[e.message][1]);
      throw e;
    }
  }));

  router.get("/transactions", current, wrap(async (req, res) => {
    const r = await pool.query(txRow + " WHERE t.from_user_id=$1 OR t.to_user_id=$1 ORDER BY t.id DESC LIMIT 250", [req.user.id]);
    res.json(r.rows.map(formatTx));
  }));

  router.get("/transactions/:id", current, wrap(async (req, res) => {
    const r = await pool.query(txRow + " WHERE t.id=$1 AND (t.from_user_id=$2 OR t.to_user_id=$2)", [Number(req.params.id),req.user.id]);
    if (!r.rows[0]) return fail(res,404,"Transaction not found.");
    const notes = await pool.query("SELECT note,updated_at FROM public.transaction_notes WHERE transaction_id=$1 AND user_id=$2", [Number(req.params.id),req.user.id]);
    const international = r.rows[0].type === "international_transfer" ? await pool.query("SELECT source_currency,source_amount_cents,destination_currency,beneficiary_name,beneficiary_country,beneficiary_bank,beneficiary_account,swift_bic,iban,purpose,quoted_rate,recipient_amount_cents,status,recipient_email FROM public.international_transfer_requests WHERE reference=$1 AND user_id=$2",[r.rows[0].reference,req.user.id]) : {rows:[]};
    const transfer=international.rows[0]||null;
    res.json({ transaction:formatTx(r.rows[0]), note:notes.rows[0] || null, internationalTransfer:transfer ? {...transfer,source_amount:money(transfer.source_amount_cents),recipient_amount:transfer.recipient_amount_cents==null?null:money(transfer.recipient_amount_cents)} : null });
  }));

  router.put("/transactions/:id/note", current, wrap(async (req, res) => {
    const id = Number(req.params.id);
    const note = clean(req.body.note,500);
    const own = await pool.query("SELECT id FROM public.transactions WHERE id=$1 AND (from_user_id=$2 OR to_user_id=$2)",[id,req.user.id]);
    if (!own.rowCount) return fail(res,404,"Transaction not found.");
    if (!note) await pool.query("DELETE FROM public.transaction_notes WHERE transaction_id=$1 AND user_id=$2",[id,req.user.id]);
    else await pool.query("INSERT INTO public.transaction_notes(user_id,transaction_id,note) VALUES($1,$2,$3) ON CONFLICT(user_id,transaction_id) DO UPDATE SET note=EXCLUDED.note,updated_at=now()",[req.user.id,id,note]);
    res.json({ok:true});
  }));

  router.get("/vault/status", current, wrap(async (req,res) => {
    const row=(await pool.query("SELECT (passcode_hash IS NOT NULL) AS passcode_configured,locked_until FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0]||{};
    const now=Date.now(),rememberUntil=Number(req.session.vaultRememberUntil||0),sessionExpiresAt=Number(req.session.vaultUnlockedAt||0)+10*60*1000,remembered=!!req.session.vaultUnlockedAt&&rememberUntil>now,unlocked=!!req.session.vaultUnlockedAt&&(now<=sessionExpiresAt||remembered);if(!unlocked){delete req.session.vaultUnlockedAt;delete req.session.vaultRememberUntil}res.json({passcodeConfigured:!!row.passcode_configured,lockedUntil:row.locked_until||null,unlocked,remembered,sessionExpiresAt:remembered?rememberUntil:sessionExpiresAt,rememberUntil:remembered?rememberUntil:null});
  }));

  router.get("/vault", current, wrap(async (req, res) => {
    const vaultSessionValid=!!req.session.vaultUnlockedAt&&(Date.now()-req.session.vaultUnlockedAt<=10*60*1000||(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil)); if(!vaultSessionValid){delete req.session.vaultUnlockedAt;delete req.session.vaultRememberUntil;return fail(res,423,"Unlock your Private Vault to continue.");}
    const [wallets, credential, prefs, restrictions] = await Promise.all([
      pool.query("SELECT w.id,w.currency,w.balance_cents,w.status,COALESCE(c.transfer_enabled,true) AS transfer_enabled FROM public.wallets w LEFT JOIN public.wallet_controls c ON c.wallet_id=w.id WHERE w.user_id=$1 ORDER BY w.currency",[req.user.id]),
      pool.query("SELECT (passcode_hash IS NOT NULL) AS passcode_configured,(transaction_pin_hash IS NOT NULL) AS transaction_pin_configured,locked_until FROM public.vault_credentials WHERE user_id=$1",[req.user.id]),
      pool.query("SELECT email_alerts,receipt_emails,require_vault_for_transfer,transfer_email_status,transfer_email_subject,transfer_email_message FROM public.vault_preferences WHERE user_id=$1",[req.user.id]),
      pool.query("SELECT restriction_type,reason FROM public.admin_restrictions WHERE user_id=$1 AND active=true AND restriction_type IN ('vault_access','wallet_access')",[req.user.id])
    ]);
    res.json({accountNo:req.user.account_no,name:req.user.name,email:req.user.email,wallets:wallets.rows.map(w=>Object.assign({},w,{balance:money(w.balance_cents)})),security:credential.rows[0] || {passcode_configured:false,transaction_pin_configured:false},preferences:prefs.rows[0] || {email_alerts:true,receipt_emails:true,require_vault_for_transfer:false,transfer_email_status:"completed"},restrictions:restrictions.rows,sessionUnlocked:!!req.session.vaultUnlockedAt,note:"Private Vault controls protect your DUTSTAR account activity. They do not hold funds at a bank or initiate external payments."});
  }));

  router.post("/vault/passcode/setup", current, wrap(async (req,res) => {
    const code = String(req.body.passcode || "");
    if (!/^[0-9]{6}$/.test(code)) return fail(res,400,"Vault passcode must contain exactly six digits.");
    const existing=(await pool.query("SELECT passcode_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
    if (existing && existing.passcode_hash && (!req.session.vaultUnlockedAt || (Date.now()-req.session.vaultUnlockedAt>10*60*1000 && !(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil)))) return fail(res,423,"Unlock the Vault before changing its passcode.");
    if (await activeRestriction(pool,req.user.id,"vault_access")) return fail(res,403,"Vault access is restricted. Contact support.");
    const hash = await bcrypt.hash(code,12);
    await pool.query("INSERT INTO public.vault_credentials(user_id,passcode_hash) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET passcode_hash=EXCLUDED.passcode_hash,failed_attempts=0,locked_until=NULL,updated_at=now()",[req.user.id,hash]);
    await audit(pool,req.user.id,"VAULT_PASSCODE_SET","Customer configured vault passcode.");
    res.json({ok:true});
  }));

  router.post("/vault/unlock", current, wrap(async (req,res) => {
    if (await activeRestriction(pool,req.user.id,"vault_access")) return fail(res,403,"Vault access is restricted. Contact support.");
    const row = (await pool.query("SELECT * FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
    if (!row || !row.passcode_hash) return fail(res,409,"Set up your six-digit Vault passcode first.");
    if (row.locked_until && new Date(row.locked_until) > new Date()) return fail(res,423,"Vault is temporarily locked. Try again later.");
    const ok = await bcrypt.compare(String(req.body.passcode || ""),row.passcode_hash);
    if (!ok) {
      const attempts = Number(row.failed_attempts || 0) + 1;
      const lock = attempts >= 5 ? new Date(Date.now()+frankfurterFallbackCacheTtlMs) : null;
      await pool.query("UPDATE public.vault_credentials SET failed_attempts=$1,locked_until=$2,updated_at=now() WHERE user_id=$3",[attempts,lock,req.user.id]);
      return fail(res,401,lock ? "Too many failed attempts. Vault locked for 15 minutes." : "Incorrect Vault passcode.");
    }
    await pool.query("UPDATE public.vault_credentials SET failed_attempts=0,locked_until=NULL,updated_at=now() WHERE user_id=$1",[req.user.id]);
    req.session.vaultUnlockedAt = Date.now();
    req.session.vaultRememberUntil = req.body.rememberDevice === true ? Date.now() + 30*24*60*60*1000 : null;
    req.session.cookie.maxAge = req.body.rememberDevice === true ? 30*24*60*60*1000 : 8*60*60*1000;
    await audit(pool,req.user.id,"VAULT_UNLOCKED","Vault session opened.");
    await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
    res.json({ok:true,remembered:req.body.rememberDevice===true,rememberUntil:req.session.vaultRememberUntil||null,expiresInMinutes:10});
  }));

  router.post("/vault/lock", current, wrap(async (req,res) => {
    delete req.session.vaultUnlockedAt; delete req.session.vaultRememberUntil;
    await audit(pool,req.user.id,"VAULT_LOCKED","Vault session closed.");
    res.json({ok:true});
  }));

  router.patch("/vault/preferences", current, wrap(async (req,res) => {
    const p = req.body || {};
    const transferEmailStatus=String(p.transferEmailStatus||"completed").toLowerCase();
    if(!["completed","pending","failed","rejected"].includes(transferEmailStatus))return fail(res,400,"Choose completed, pending, failed or rejected for the transfer email status.");
    const customSubject=p.transferEmailSubject==null?null:String(p.transferEmailSubject).trim();
    const customMessage=p.transferEmailMessage==null?null:String(p.transferEmailMessage).trim();
    if((customSubject!==null||customMessage!==null)){
      const mode=await activeVaultMode(req.user.id);
      if(!mode||![3,4].includes(Number(mode.mode)))return fail(res,403,"Custom recipient email templates require active Vault Mode 3 or Mode 4.");
      if((customSubject||"").length>160||(customMessage||"").length>1200)return fail(res,400,"Email subject is limited to 160 characters and message to 1,200 characters.");
      if(/https?:\/\/|www\.|\b(bank statement|proof of payment|funds received|settled externally)\b/i.test((customSubject||"")+" "+(customMessage||"")))return fail(res,400,"Custom text cannot include external payment links or claims of bank settlement or funds receipt.");
    }
    await pool.query("INSERT INTO public.vault_preferences(user_id,email_alerts,receipt_emails,require_vault_for_transfer,transfer_email_status,transfer_email_subject,transfer_email_message) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(user_id) DO UPDATE SET email_alerts=EXCLUDED.email_alerts,receipt_emails=EXCLUDED.receipt_emails,require_vault_for_transfer=EXCLUDED.require_vault_for_transfer,transfer_email_status=EXCLUDED.transfer_email_status,transfer_email_subject=COALESCE(EXCLUDED.transfer_email_subject,vault_preferences.transfer_email_subject),transfer_email_message=COALESCE(EXCLUDED.transfer_email_message,vault_preferences.transfer_email_message),updated_at=now()",[req.user.id,p.emailAlerts !== false,p.receiptEmails !== false,p.requireVaultForTransfer === true,transferEmailStatus,customSubject,customMessage]);
    await audit(pool,req.user.id,"VAULT_PREFERENCES_UPDATED","Customer updated Vault preferences.");
    res.json({ok:true});
  }));

  router.put("/vault/transaction-pin", current, wrap(async (req,res) => fail(res,410,"Use the email-verified security settings flow to change your transaction PIN.")));

  router.get("/wallets", current, wrap(async (req,res) => {
    await ensureWalletAccountNumbers();
    const r = await pool.query("SELECT id,account_no,currency,balance_cents,status,daily_limit_cents,monthly_limit_cents FROM public.wallets w WHERE w.user_id=$1 ORDER BY w.currency",[req.user.id]);
    res.json(r.rows.map(w=>Object.assign({},w,{balance:money(w.balance_cents),dailyLimit:w.daily_limit_cents == null ? null : money(w.daily_limit_cents),monthlyLimit:w.monthly_limit_cents == null ? null : money(w.monthly_limit_cents)})));
  }));

  router.patch("/wallets/:id/settings", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.walletPreferences)return fail(res,403,"Customer wallet preferences are disabled by the administrator.");
    const id=Number(req.params.id),active=req.body.active;
    if(!Number.isSafeInteger(id)||id<=0||typeof active!=="boolean")return fail(res,400,"Choose a valid wallet status.");
    const parseLimit=(raw,label)=>{if(raw===null||raw===undefined||raw==="")return null;if(!Number.isFinite(Number(raw))||Number(raw)<0||Number(raw)>1000000000)throw new Error("Enter a valid "+label+".");return toCents(raw)};
    let daily,monthly;try{daily=parseLimit(req.body.dailyLimit,"daily limit");monthly=parseLimit(req.body.monthlyLimit,"monthly limit")}catch(e){return fail(res,400,e.message)}
    const wallet=(await pool.query("SELECT id,currency,status FROM public.wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[id,req.user.id])).rows[0];
    if(!wallet)return fail(res,404,"Wallet not found.");if(wallet.status==="frozen"&&active)return fail(res,409,"This wallet is frozen by an administrator. Contact support to reactivate it.");
    const nextStatus=active?"active":"inactive";
    await pool.query("UPDATE public.wallets SET status=$1,daily_limit_cents=$2,monthly_limit_cents=$3,updated_at=now() WHERE id=$4 AND user_id=$5",[nextStatus,daily,monthly,id,req.user.id]);
    await audit(pool,req.user.id,"CUSTOMER_WALLET_SETTINGS_UPDATED",wallet.currency+" wallet set to "+nextStatus+"; daily limit "+(daily===null?"unlimited":money(daily))+"; monthly limit "+(monthly===null?"unlimited":money(monthly)));
    res.json({ok:true,message:"Wallet settings updated.",status:nextStatus,dailyLimit:daily===null?null:money(daily),monthlyLimit:monthly===null?null:money(monthly)});
  }));

  const adminSettingsDefaults={"push":{"enabled":true,"supportMessages":true,"supportReplies":true,"mailboxEmails":true,"systemAlerts":true},"permissions":{"customerSelfService":true,"profileEdits":true,"profilePhoto":true,"usernameSetup":true,"walletPreferences":true,"supportAccess":true,"ledgerRequests":true},"transactions":{"customerTransfers":true,"internationalTransfers":true,"billPayments":true,"withdrawals":true},"profile":{"editPhone":true,"editAddress":true,"editCountry":true,"editDateOfBirth":true,"editOccupation":true},"appearance":{"darkMode":false,"compactDisplay":true},"dashboard":{"showWalletSummary":true,"showQuickActions":true,"showRecentActivity":true,"showAccountSummary":true},"vault":{"modePurchases":true,"mode1":true,"mode2":true,"mode3":true,"mode4":true,"modeWalletControls":true,"modeTransfer":true,"modeEmailAlerts":true},"defaults":{"theme":"teal","font":"small","quickColumns":2,"recentRows":5},"vaultPricing":{"mode1":500000,"mode2":950000,"mode3":1400000,"mode4":2900000},"emailLimits":{"mode1":0,"mode2":0,"mode3":20,"mode4":50},"emailTemplates":{"transfer":{"enabled":true,"subject":"DUTSTAR transfer notification · {reference}","heading":"Transfer update","bannerTitle":"DUTSTAR BANK","bannerSubtitle":"International transfer notification","body":"Your transfer status is {{status}}.","accent":"#c8a65a","background":"#f3f6fa"},"support":{"enabled":true,"subject":"DUTSTAR BANK Support","heading":"Customer support","bannerTitle":"DUTSTAR BANK","bannerSubtitle":"Official customer support","body":"{{message}}","accent":"#c8a65a","background":"#f3f6fa"},"auth":{"enabled":true,"subject":"Your DUTSTAR BANK verification code","heading":"Verify your email","bannerTitle":"DUTSTAR BANK","bannerSubtitle":"Secure account access","body":"Use the verification code sent by our authentication provider.","accent":"#c8a65a","background":"#f3f6fa"}}};
  const ensureAdminSettingsSchema=()=>pool.query("CREATE TABLE IF NOT EXISTS public.admin_app_settings (setting_key text PRIMARY KEY, settings jsonb NOT NULL, updated_by bigint, updated_at timestamptz NOT NULL DEFAULT now())");
  const mergeAdminSettings=input=>{const out=JSON.parse(JSON.stringify(adminSettingsDefaults));if(!input||typeof input!=="object"||Array.isArray(input))return out;for(const group of ["permissions","transactions","profile","appearance","dashboard","vault","push"])if(input[group]&&typeof input[group]==="object")for(const key of Object.keys(out[group]))if(typeof input[group][key]==="boolean")out[group][key]=input[group][key];const d=input.defaults||{};if(["teal","blue","violet"].includes(d.theme))out.defaults.theme=d.theme;if(["small","medium","large"].includes(d.font))out.defaults.font=d.font;if([2,3,4].includes(Number(d.quickColumns)))out.defaults.quickColumns=Number(d.quickColumns);if([3,5,10].includes(Number(d.recentRows)))out.defaults.recentRows=Number(d.recentRows);for(let n=1;n<=4;n++){const k="mode"+n;if(Number.isSafeInteger(Number(input.vaultPricing?.[k]))&&Number(input.vaultPricing[k])>=100)out.vaultPricing[k]=Math.min(100000000,Math.round(Number(input.vaultPricing[k])));if(Number.isSafeInteger(Number(input.emailLimits?.[k]))&&Number(input.emailLimits[k])>=0)out.emailLimits[k]=Math.min(10000,Math.round(Number(input.emailLimits[k])))}for(const k of ["transfer","support","auth"]){const t=input.emailTemplates?.[k];if(!t||typeof t!=="object")continue;out.emailTemplates[k].enabled=t.enabled!==false;for(const f of ["subject","heading","bannerTitle","bannerSubtitle","body"])if(typeof t[f]==="string")out.emailTemplates[k][f]=t[f].slice(0,f==="body"?3000:240);for(const f of ["accent","background"])if(typeof t[f]==="string"&&/^#[0-9a-f]{6}$/i.test(t[f]))out.emailTemplates[k][f]=t[f]}return out};
  const readAdminSettings=async()=>{await ensureAdminSettingsSchema();const row=(await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];return mergeAdminSettings(row&&row.settings)};
  router.get("/app/defaults",current,wrap(async(req,res)=>{await ensureAdminSettingsSchema();const row=(await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];const s=mergeAdminSettings(row&&row.settings);res.json({preferences:{theme:s.defaults.theme,font:s.defaults.font,darkMode:s.appearance.darkMode,padding:s.appearance.compactDisplay?2:3,margin:s.appearance.compactDisplay?2:3,quickColumns:s.defaults.quickColumns,quickActions:["transfer","bill","savings","history"],walletStyle:"gradient",walletPosition:"top",balanceStyle:"prominent"},dashboard:s.dashboard,defaults:s.defaults})}));
  router.get("/admin/settings",current,admin,wrap(async(req,res)=>{await ensureAdminSettingsSchema();const row=(await pool.query("SELECT settings,updated_at FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];res.json({settings:mergeAdminSettings(row&&row.settings),updatedAt:row&&row.updated_at||null})}));
  router.put("/admin/settings",current,superAdmin,wrap(async(req,res)=>{await ensureAdminSettingsSchema();const settings=mergeAdminSettings(req.body.settings);await pool.query("INSERT INTO public.admin_app_settings(setting_key,settings,updated_by,updated_at) VALUES($1,$2::jsonb,$3,now()) ON CONFLICT(setting_key) DO UPDATE SET settings=EXCLUDED.settings,updated_by=EXCLUDED.updated_by,updated_at=now()",["global",JSON.stringify(settings),req.user.id]);await audit(pool,req.user.id,"ADMIN_APP_SETTINGS_UPDATED","Updated global app permissions, profile rules, appearance defaults, dashboard defaults and Vault MODE access.");res.json({ok:true,settings,updatedAt:new Date().toISOString()})}));
  router.get("/admin/overview", current, admin, wrap(async (req,res) => {
    const [users,transactions,wallets,recent,requests] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS n FROM public.users WHERE role='customer'"),
      pool.query("SELECT COUNT(*)::int AS n FROM public.transactions"),
      pool.query("SELECT currency,COALESCE(SUM(balance_cents),0) AS total FROM public.wallets GROUP BY currency ORDER BY currency"),
      pool.query(txRow+" ORDER BY t.id DESC LIMIT 20"),
      pool.query("SELECT COUNT(*)::int AS n FROM public.ledger_requests WHERE status='pending'")
    ]);
    res.json({users:users.rows[0].n,transactions:transactions.rows[0].n,pendingLedgerRequests:requests.rows[0].n,wallets:wallets.rows.map(w=>Object.assign({},w,{total:money(w.total)})),recent:recent.rows.map(formatTx)});
  }));

  router.get("/admin/users", current, admin, wrap(async (req,res) => {
    await pool.query("DELETE FROM public.customer_profiles p WHERE NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id=p.user_id)");
    const r = await pool.query("SELECT u.id,u.name,u.email,u.role,u.status,u.account_no,u.created_at,p.phone,p.city,p.state FROM public.users u LEFT JOIN public.customer_profiles p ON p.user_id=u.id ORDER BY u.id DESC LIMIT 1000");
    res.json(r.rows);
  }));

  router.get("/admin/users/:id", current, admin, wrap(async (req,res) => {
    const id = Number(req.params.id);
    const user = await pool.query("SELECT u.id,u.name,u.email,u.role,u.status,u.account_no,u.created_at,p.* FROM public.users u LEFT JOIN public.customer_profiles p ON p.user_id=u.id WHERE u.id=$1",[id]);
    if (!user.rows[0]) return fail(res,404,"Customer not found.");
    const [wallets,transactions,restrictions,mode] = await Promise.all([
      pool.query("SELECT w.id,w.currency,w.balance_cents,w.status,w.daily_limit_cents,COALESCE(c.transfer_enabled,true) AS transfer_enabled FROM public.wallets w LEFT JOIN public.wallet_controls c ON c.wallet_id=w.id WHERE w.user_id=$1",[id]),
      pool.query(txRow+" WHERE t.from_user_id=$1 OR t.to_user_id=$1 ORDER BY t.id DESC LIMIT 50",[id]),
      pool.query("SELECT * FROM public.admin_restrictions WHERE user_id=$1 ORDER BY created_at DESC",[id]),
      pool.query("SELECT mode,status,starts_at,expires_at,granted_by,grant_reason FROM public.vault_mode_subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=now() AND expires_at>now() ORDER BY created_at DESC LIMIT 5",[id])
    ]);
    res.json({user:user.rows[0],wallets:wallets.rows.map(w=>Object.assign({},w,{balance:money(w.balance_cents)})),transactions:transactions.rows.map(formatTx),restrictions:restrictions.rows,vaultModes:mode.rows});
  }));

  router.patch("/admin/users/:id/profile",current,admin,wrap(async(req,res)=>{
    const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<=0)return fail(res,400,"Invalid customer ID.");
    const name=clean(req.body.name,80),email=clean(req.body.email,254).toLowerCase();
    const fields={phone:clean(req.body.phone,30),date_of_birth:req.body.dateOfBirth||null,address_line:clean(req.body.addressLine,160),city:clean(req.body.city,80),state:clean(req.body.state,80),country:clean(req.body.country,80),postal_code:clean(req.body.postalCode,20),occupation:clean(req.body.occupation,100)};
    const username=clean(req.body.username,12).toLowerCase();
    if(name.length<2||!/^.+@.+\..+$/.test(email))return fail(res,400,"Enter a valid full name and email address.");
    if(fields.date_of_birth&&!/^\d{4}-\d{2}-\d{2}$/.test(fields.date_of_birth))return fail(res,400,"Date of birth must use YYYY-MM-DD.");
    if(username&&!/^[a-z0-9_]{6,12}$/.test(username))return fail(res,400,"Username must be 6–12 characters and use only letters, numbers and underscores.");
    await pool.query("ALTER TABLE public.customer_profiles ADD COLUMN IF NOT EXISTS username text");
    await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS customer_profiles_username_lower_uq ON public.customer_profiles (lower(username))");
    const target=(await pool.query("SELECT id,role,email,auth_user_id FROM public.users WHERE id=$1",[id])).rows[0];
    if(!target)return fail(res,404,"Customer not found.");
    if(target.role==="super_admin"&&req.user.role!=="super_admin")return fail(res,403,"Only the Super Admin can edit this protected account.");
    const duplicateEmail=await pool.query("SELECT 1 FROM public.users WHERE lower(email)=lower($1) AND id<>$2 LIMIT 1",[email,id]);
    if(duplicateEmail.rowCount)return fail(res,409,"That email address is already assigned to another account.");
    if(username){const duplicate=await pool.query("SELECT 1 FROM public.customer_profiles WHERE lower(username)=$1 AND user_id<>$2 LIMIT 1",[username,id]);if(duplicate.rowCount)return fail(res,409,"That username is already assigned to another account.");}
    if(target.auth_user_id&&email!==String(target.email).toLowerCase()&&!deps.supabaseAdmin&&!deps.neonAuth){
      return fail(res,503,"Email updates require an authentication administrator connection. No profile changes were saved.");
    }
    if(target.auth_user_id&&deps.neonAuth){
      if(!req.session?.neonAuthCookies?.length)return fail(res,401,"Your administrator session must be refreshed before editing customer authentication details.");
      const authData={name};
      if(email!==String(target.email).toLowerCase())authData.email=email;
      const authUpdate=await deps.neonAuth.adminUpdateUser(req.session.neonAuthCookies,{userId:target.auth_user_id,data:authData});
      if(authUpdate.error)return fail(res,400,"Neon Auth profile update failed: "+authUpdate.error.message);
    }else if(target.auth_user_id&&email!==String(target.email).toLowerCase()){
      const authUpdate=await deps.supabaseAdmin.auth.admin.updateUserById(target.auth_user_id,{email,email_confirm:true,user_metadata:{full_name:name}});
      if(authUpdate.error)return fail(res,400,"Authentication email update failed: "+authUpdate.error.message);
    }else if(target.auth_user_id&&deps.supabaseAdmin){
      const metaUpdate=await deps.supabaseAdmin.auth.admin.updateUserById(target.auth_user_id,{user_metadata:{full_name:name}});
      if(metaUpdate.error)return fail(res,400,"Authentication profile update failed: "+metaUpdate.error.message);
    }
    await tx(async db=>{
      await db.query("UPDATE public.users SET name=$1,email=$2 WHERE id=$3",[name,email,id]);
      await db.query("INSERT INTO public.customer_profiles(user_id,username,phone,date_of_birth,address_line,city,state,country,postal_code,occupation,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()) ON CONFLICT(user_id) DO UPDATE SET username=COALESCE(EXCLUDED.username,public.customer_profiles.username),phone=EXCLUDED.phone,date_of_birth=EXCLUDED.date_of_birth,address_line=EXCLUDED.address_line,city=EXCLUDED.city,state=EXCLUDED.state,country=EXCLUDED.country,postal_code=EXCLUDED.postal_code,occupation=EXCLUDED.occupation,updated_at=now()",[id,username||null,fields.phone,fields.date_of_birth,fields.address_line,fields.city,fields.state,fields.country,fields.postal_code,fields.occupation]);
      await audit(db,req.user.id,"ADMIN_CUSTOMER_PROFILE_UPDATED","Administrator updated profile details for customer "+id+".");
    });
    res.json({ok:true,message:"Customer profile details updated."});
  }));

  router.patch("/admin/users/:id/status", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), status=clean(req.body.status,20);
    if (!["active","suspended","restricted"].includes(status)) return fail(res,400,"Invalid customer status.");
    const target=(await pool.query("SELECT id,role,status,auth_user_id FROM public.users WHERE id=$1",[id])).rows[0];
    if (!target || target.role==="super_admin" || (target.role==="staff_admin" && req.user.role!=="super_admin")) return fail(res,403,"This account cannot be changed by your role.");
    if(target.auth_user_id&&deps.neonAuth&&target.status!==status){
      if(status==="suspended")await deps.neonAuth.adminBanUser(req.session.neonAuthCookies||[],{userId:target.auth_user_id,banReason:"Account suspended by DUTSTAR administrator."});
      else if(status==="active"&&target.status==="suspended")await deps.neonAuth.adminUnbanUser(req.session.neonAuthCookies||[],{userId:target.auth_user_id});
    }
    await pool.query("UPDATE public.users SET status=$1 WHERE id=$2",[status,id]);
    await audit(pool,req.user.id,"CUSTOMER_STATUS_CHANGED","User "+id+" status set to "+status);
    res.json({ok:true});
  }));

  router.patch("/admin/users/:id/role", current, superAdmin, wrap(async (req,res) => {
    const id=Number(req.params.id), role=clean(req.body.role,30);
    if (!["customer","staff_admin"].includes(role)) return fail(res,400,"Invalid role.");
    const target=(await pool.query("SELECT id,role,auth_user_id FROM public.users WHERE id=$1",[id])).rows[0];
    if (!target || target.role==="super_admin") return fail(res,403,"Protected account.");
    if(target.auth_user_id&&deps.neonAuth){
      await deps.neonAuth.adminSetUserRole(req.session.neonAuthCookies||[],{userId:target.auth_user_id,role:role==="staff_admin"?"admin":"user"});
    }
    await pool.query("UPDATE public.users SET role=$1 WHERE id=$2",[role,id]);
    await audit(pool,req.user.id,"CUSTOMER_ROLE_CHANGED","User "+id+" role set to "+role);
    res.json({ok:true});
  }));

  router.post("/admin/users/:id/funding", current, admin, wrap(async (req,res) => {
    const userId=Number(req.params.id), walletId=Number(req.body.walletId), accountNo=clean(req.body.accountNo,24).toUpperCase(), direction=clean(req.body.direction,10), description=clean(req.body.description,240), activityAt=new Date(req.body.activityAt);
    if(!Number.isSafeInteger(userId)||userId<=0||!Number.isSafeInteger(walletId)||walletId<=0||!/^DS[0-9]{10}$/.test(accountNo)||!["credit","debit"].includes(direction)||!validAmount(req.body.amount)||description.length<3||!req.body.activityAt||Number.isNaN(activityAt.getTime()))return fail(res,400,"Provide a valid wallet, credit/debit action, amount, description and activity date.");
    const value=toCents(req.body.amount), ref=reference();
    if(value<1)return fail(res,400,"Amount must be at least 0.01.");
    await tx(async db=>{
      const target=(await db.query("SELECT id,role,status,account_no FROM public.users WHERE id=$1 AND upper(btrim(account_no))=$2 FOR UPDATE",[userId,accountNo])).rows[0];
      if(!target||(target.role!=="customer"&&Number(target.id)!==Number(req.user.id)))throw new Error("CUSTOMER_NOT_FOUND");
      if(target.status!=="active")throw new Error("CUSTOMER_INACTIVE");
      const wallet=(await db.query("SELECT * FROM public.wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[walletId,userId])).rows[0];
      if(!wallet)throw new Error("WALLET_NOT_FOUND");
      const system=(await db.query("SELECT * FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[wallet.currency])).rows[0];
      if(!system)throw new Error("WALLET_NOT_FOUND");
      if(direction==="debit"&&Number(wallet.balance_cents)<value)throw new Error("INSUFFICIENT_BALANCE");
      const delta=direction==="credit"?value:-value;
      await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[delta,wallet.id]);
      await db.query("UPDATE public.system_wallets SET balance_cents=balance_cents-$1 WHERE id=$2",[delta,system.id]);
      const tr=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata,created_at) VALUES($1,$2,$3,$4,$5,$6,'completed',$7,$8,$9,$10) RETURNING id",[ref,direction==="debit"?userId:null,direction==="credit"?userId:null,wallet.currency,value,"admin_"+direction,description,req.user.id,JSON.stringify({channel:"admin_user_funding",external_settlement:false,activity_date:activityAt.toISOString(),posted_at:new Date().toISOString()}),activityAt.toISOString()])).rows[0];
      if(direction==="credit"){await addPosting(db,tr.id,null,system.id,"debit",value);await addPosting(db,tr.id,wallet.id,null,"credit",value)}else{await addPosting(db,tr.id,wallet.id,null,"debit",value);await addPosting(db,tr.id,null,system.id,"credit",value)}
      await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,$3)",[tr.id,req.user.id,"Admin "+direction+" posted. Activity date: "+activityAt.toISOString()+". "+description]);
      await audit(db,req.user.id,"ADMIN_USER_FUNDING",direction+" "+wallet.currency+" "+money(value)+" for customer "+target.account_no+" wallet "+wallet.id+"; activity date "+activityAt.toISOString()+"; "+description);
    });
    res.json({ok:true,message:"Wallet "+direction+" posted successfully.",reference:ref});
  }));

  router.patch("/admin/users/:id/profile", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), name=clean(req.body.name,80);
    if (name.length<2) return fail(res,400,"Enter a valid customer name.");
    await pool.query("UPDATE public.users SET name=$1 WHERE id=$2",[name,id]);
    await audit(pool,req.user.id,"ADMIN_PROFILE_CORRECTION","Customer "+id+" name corrected by administrator.");
    res.json({ok:true});
  }));

  router.patch("/admin/wallets/:id", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), status=clean(req.body.status,20);
    if (!["active","frozen","restricted"].includes(status)) return fail(res,400,"Invalid wallet status.");
    const r=await pool.query("UPDATE public.wallets SET status=$1,updated_at=now() WHERE id=$2 RETURNING id,user_id,currency,status",[status,id]);
    if (!r.rowCount) return fail(res,404,"Wallet not found.");
    await pool.query("INSERT INTO public.wallet_controls(wallet_id,updated_by) VALUES($1,$2) ON CONFLICT(wallet_id) DO UPDATE SET updated_by=EXCLUDED.updated_by,updated_at=now()",[id,req.user.id]);
    await audit(pool,req.user.id,"WALLET_STATUS_CHANGED","Wallet "+id+" set to "+status);
    res.json({ok:true,wallet:r.rows[0]});
  }));

  router.patch("/admin/wallets/:id/controls", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), enabled=req.body.transferEnabled;
    const raw=req.body.dailyLimit;
    if (!Number.isSafeInteger(id) || id<=0 || typeof enabled!=="boolean") return fail(res,400,"Provide valid wallet controls.");
    let limit=null;
    if (raw!==null && raw!==undefined && String(raw).trim()!=="") {
      const n=Number(raw);
      if (!Number.isFinite(n) || n<0 || n>1000000000) return fail(res,400,"Daily limit must be between zero and 1,000,000,000.");
      limit=toCents(n);
    }
    await tx(async db => {
      const wallet=(await db.query("SELECT id,user_id,currency FROM public.wallets WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if (!wallet) throw new Error("WALLET_NOT_FOUND");
      await db.query("UPDATE public.wallets SET daily_limit_cents=$1,updated_at=now() WHERE id=$2",[limit,id]);
      await db.query("INSERT INTO public.wallet_controls(wallet_id,transfer_enabled,updated_by) VALUES($1,$2,$3) ON CONFLICT(wallet_id) DO UPDATE SET transfer_enabled=EXCLUDED.transfer_enabled,updated_by=EXCLUDED.updated_by,updated_at=now()",[id,enabled,req.user.id]);
      await audit(db,req.user.id,"WALLET_CONTROLS_UPDATED","Wallet "+id+" transfer_enabled="+enabled+" daily_limit="+(limit===null?"unlimited":money(limit)));
    });
    res.json({ok:true});
  }));

  router.get("/admin/restrictions", current, admin, wrap(async (req,res) => {
    const r=await pool.query("SELECT r.*,u.name AS customer_name,u.account_no FROM public.admin_restrictions r JOIN public.users u ON u.id=r.user_id ORDER BY r.created_at DESC LIMIT 500");
    res.json(r.rows);
  }));

  router.post("/admin/restrictions", current, admin, wrap(async (req,res) => {
    const userId=Number(req.body.userId), type=clean(req.body.type,30), reason=clean(req.body.reason,300);
    if (!["transfers","wallet_access","vault_access","account_access"].includes(type) || reason.length<5) return fail(res,400,"Choose a valid restriction and provide a reason.");
    const user=(await pool.query("SELECT id,role FROM public.users WHERE id=$1",[userId])).rows[0];
    if (!user || user.role==="super_admin" || (user.role==="staff_admin" && req.user.role!=="super_admin")) return fail(res,403,"This customer cannot be restricted.");
    const r=await pool.query("INSERT INTO public.admin_restrictions(user_id,restriction_type,reason,created_by) VALUES($1,$2,$3,$4) RETURNING *",[userId,type,reason,req.user.id]);
    await audit(pool,req.user.id,"CUSTOMER_RESTRICTION_ADDED","Restriction "+type+" applied to user "+userId);
    res.status(201).json(r.rows[0]);
  }));

  router.post("/admin/restrictions/:id/remove", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id);
    const r=await pool.query("UPDATE public.admin_restrictions SET active=false,removed_by=$1,removed_at=now() WHERE id=$2 AND active=true RETURNING *",[req.user.id,id]);
    if (!r.rowCount) return fail(res,404,"Active restriction not found.");
    await audit(pool,req.user.id,"CUSTOMER_RESTRICTION_REMOVED","Restriction "+id+" removed.");
    res.json({ok:true});
  }));

  router.post("/admin/adjustment", current, admin, wrap(async (req,res) => {
    const account=clean(req.body.accountNo,24).toUpperCase(), currency=clean(req.body.currency,3).toUpperCase(), direction=clean(req.body.direction,10), reason=clean(req.body.reason,300);
    if (!currencies.includes(currency) || !validAmount(req.body.amount) || !["credit","debit"].includes(direction) || reason.length<8) return fail(res,400,"Provide a valid adjustment, amount, currency and reason (at least 8 characters).");
    const value=toCents(req.body.amount), ref=reference();
    await tx(async db => {
      const target=(await db.query("SELECT id,role,status FROM public.users WHERE upper(btrim(account_no))=$1 FOR UPDATE",[account])).rows[0];
      if (!target || (target.role!=="customer" && Number(target.id)!==Number(req.user.id))) throw new Error("CUSTOMER_NOT_FOUND");
      if (target.status!=="active") throw new Error("CUSTOMER_INACTIVE");
      const wallet=await getWallet(db,target.id,currency,true);
      const system=(await db.query("SELECT * FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[currency])).rows[0];
      if (!wallet || !system) throw new Error("WALLET_NOT_FOUND");
      if (direction==="debit" && wallet.balance_cents<value) throw new Error("INSUFFICIENT_BALANCE");
      await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[direction==="credit"?value:-value,wallet.id]);
      await db.query("UPDATE public.system_wallets SET balance_cents=balance_cents+$1 WHERE id=$2",[direction==="credit"?-value:value,system.id]);
      const tr=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,$3,$4,$5,$6,'completed',$7,$8,$9) RETURNING id",[ref,direction==="debit"?target.id:null,direction==="credit"?target.id:null,currency,value,"admin_"+direction,reason,req.user.id,JSON.stringify({channel:"admin_ledger_adjustment",external_settlement:false})])).rows[0];
      if (direction==="credit") { await addPosting(db,tr.id,null,system.id,"debit",value); await addPosting(db,tr.id,wallet.id,null,"credit",value); }
      else { await addPosting(db,tr.id,wallet.id,null,"debit",value); await addPosting(db,tr.id,null,system.id,"credit",value); }
      await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,$3)",[tr.id,req.user.id,reason]);
      await audit(db,req.user.id,"LEDGER_ADJUSTMENT",direction+" "+currency+" "+money(value)+" for "+account+"; "+reason);
    });
    res.json({ok:true,message:"Account balance adjustment recorded.",reference:ref});
  }));

  router.post("/ledger-requests", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.ledgerRequests)return fail(res,403,"Customer ledger requests are disabled by the administrator.");
    const currency=clean(req.body.currency,3).toUpperCase(), amount=req.body.amount, type=clean(req.body.type,20), description=clean(req.body.description,240);
    if (!currencies.includes(currency) || !validAmount(amount) || !["credit_review","debit_review"].includes(type)) return fail(res,400,"Enter a valid balance adjustment request.");
    const r=await pool.query("INSERT INTO public.ledger_requests(reference,user_id,currency,amount_cents,request_type,description) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[reference(),req.user.id,currency,toCents(amount),type,description]);
    await audit(pool,req.user.id,"LEDGER_REVIEW_REQUESTED",type+" "+currency+" "+money(toCents(amount)));
    res.status(201).json(r.rows[0]);
  }));

  router.get("/ledger-requests", current, wrap(async (req,res) => {
    const r=await pool.query("SELECT id,reference,currency,amount_cents,request_type,status,description,review_note,created_at,reviewed_at FROM public.ledger_requests WHERE user_id=$1 ORDER BY id DESC LIMIT 100",[req.user.id]);
    res.json(r.rows.map(x=>Object.assign({},x,{amount:money(x.amount_cents)})));
  }));

  router.get("/admin/ledger-requests", current, admin, wrap(async (req,res) => {
    const r=await pool.query("SELECT l.*,u.name AS customer_name,u.email,u.account_no FROM public.ledger_requests l JOIN public.users u ON u.id=l.user_id ORDER BY CASE WHEN l.status='pending' THEN 0 ELSE 1 END,l.id DESC LIMIT 500");
    res.json(r.rows.map(x=>Object.assign({},x,{amount:money(x.amount_cents)})));
  }));

  router.patch("/admin/ledger-requests/:id", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), decision=clean(req.body.status,20), note=clean(req.body.note,300);
    if (!["approved","rejected"].includes(decision)) return fail(res,400,"Decision must be approved or rejected.");
    await tx(async db => {
      const request=(await db.query("SELECT * FROM public.ledger_requests WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if (!request || request.status!=="pending") throw new Error("REQUEST_NOT_PENDING");
      if (decision==="approved") {
        const wallet=await getWallet(db,request.user_id,request.currency,true);
        const system=(await db.query("SELECT * FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[request.currency])).rows[0];
        if (!wallet || !system) throw new Error("WALLET_NOT_FOUND");
        const credit=request.request_type==="credit_review";
        if (!credit && wallet.balance_cents<request.amount_cents) throw new Error("INSUFFICIENT_BALANCE");
        const delta=credit?request.amount_cents:-request.amount_cents;
        await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[delta,wallet.id]);
        await db.query("UPDATE public.system_wallets SET balance_cents=balance_cents-$1 WHERE id=$2",[delta,system.id]);
        const ref=reference();
        const tr=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,$3,$4,$5,$6,'completed',$7,$8,$9) RETURNING id",[ref,credit?null:request.user_id,credit?request.user_id:null,request.currency,request.amount_cents,"admin_"+(credit?"credit":"debit"),"Approved ledger review: "+(request.description||""),req.user.id,JSON.stringify({channel:"reviewed_internal_ledger",external_settlement:false,fx_base_currency:request.usd_fx_rate==null?null:"USD",fx_rate:request.usd_fx_rate==null?null:String(request.usd_fx_rate),fx_rate_date:request.usd_fx_rate_date||null,usd_equivalent_cents:request.usd_equivalent_cents==null?null:String(request.usd_equivalent_cents)})])).rows[0];
        if (credit) { await addPosting(db,tr.id,null,system.id,"debit",request.amount_cents); await addPosting(db,tr.id,wallet.id,null,"credit",request.amount_cents); }
        else { await addPosting(db,tr.id,wallet.id,null,"debit",request.amount_cents); await addPosting(db,tr.id,null,system.id,"credit",request.amount_cents); }
        await db.query("UPDATE public.ledger_requests SET status=$1,reviewed_by=$2,review_note=$3,reviewed_at=now(),transaction_id=$4 WHERE id=$5",[decision,req.user.id,note,tr.id,id]);
      } else {
        await db.query("UPDATE public.ledger_requests SET status=$1,reviewed_by=$2,review_note=$3,reviewed_at=now() WHERE id=$4",[decision,req.user.id,note,id]);
      }
      await audit(db,req.user.id,"LEDGER_REQUEST_"+decision.toUpperCase(),"Request "+id+" reviewed: "+note);
    });
    res.json({ok:true});
  }));

  router.get("/admin/transactions", current, admin, wrap(async (req,res) => {
    const r=await pool.query(txRow+" ORDER BY t.id DESC LIMIT 500");
    res.json(r.rows.map(formatTx));
  }));

  router.patch("/admin/transactions/:id/status", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id), status=clean(req.body.status,24), note=clean(req.body.note,300);
    if (!["under_review","flagged","rejected"].includes(status)) return fail(res,400,"Allowed review states are under_review, flagged or rejected. Use a reversal for completed transfers.");
    await tx(async db => {
      const item=(await db.query("SELECT id,status FROM public.transactions WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if (!item) throw new Error("TRANSACTION_NOT_FOUND");
      if (item.status==="reversed") throw new Error("ORIGINAL_NOT_REVERSIBLE");
      await db.query("UPDATE public.transactions SET status=$1,updated_at=now() WHERE id=$2",[status,id]);
      await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,$2,$3,$4,$5)",[id,item.status,status,req.user.id,note]);
      await audit(db,req.user.id,"TRANSACTION_REVIEW_STATUS_CHANGED","Transaction "+id+" status "+item.status+" -> "+status+"; "+note);
    });
    res.json({ok:true});
  }));

  router.patch("/admin/transactions/:id/details", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id),description=clean(req.body.description,240),note=clean(req.body.note,300);
    if(!Number.isSafeInteger(id)||id<=0||description.length<3||note.length<8)return fail(res,400,"Provide a description and an audit reason of at least 8 characters.");
    await tx(async db=>{
      const item=(await db.query("SELECT id,description,status FROM public.transactions WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!item)throw new Error("TRANSACTION_NOT_FOUND");
      if(item.status==="reversed")throw new Error("ORIGINAL_NOT_REVERSIBLE");
      await db.query("UPDATE public.transactions SET description=$1,updated_at=now() WHERE id=$2",[description,id]);
      await audit(db,req.user.id,"TRANSACTION_DESCRIPTION_CORRECTED","Transaction "+id+" description corrected. Previous: "+String(item.description||"").slice(0,120)+"; new: "+description+"; reason: "+note);
    });
    res.json({ok:true});
  }));
  router.post("/admin/transactions/:id/reverse", current, superAdmin, wrap(async (req,res) => {
    const id=Number(req.params.id), reason=clean(req.body.reason,300);
    if (reason.length<8) return fail(res,400,"Provide a reversal reason of at least eight characters.");
    const reversalRef=reference();
    await tx(async db => {
      const original=(await db.query("SELECT * FROM public.transactions WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if (!original || original.status!=="completed" || original.reversed_transaction_id || original.type!=="internal_transfer") throw new Error("ORIGINAL_NOT_REVERSIBLE");
      const ids=[original.from_user_id,original.to_user_id].sort((a,b)=>Number(a)-Number(b));
      await db.query("SELECT id FROM public.users WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE",[ids]);
      const sender=await getWallet(db,original.from_user_id,original.currency,true);
      const receiver=await getWallet(db,original.to_user_id,original.currency,true);
      if (!sender || !receiver || Number(receiver.balance_cents)<Number(original.amount_cents)) throw new Error("RECIPIENT_FUNDS_CHANGED");
      await db.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2",[original.amount_cents,receiver.id]);
      await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[original.amount_cents,sender.id]);
      const rev=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,$3,$4,$5,'transfer_reversal','completed',$6,$7,$8) RETURNING id",[reversalRef,original.to_user_id,original.from_user_id,original.currency,original.amount_cents,reason,req.user.id,JSON.stringify({reverses:original.reference,external_settlement:false})])).rows[0];
      await addPosting(db,rev.id,receiver.id,null,"debit",original.amount_cents);
      await addPosting(db,rev.id,sender.id,null,"credit",original.amount_cents);
      await db.query("UPDATE public.transactions SET status='reversed',reversed_transaction_id=$1,updated_at=now() WHERE id=$2",[rev.id,id]);
      await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,'completed','reversed',$2,$3)",[id,req.user.id,reason]);
      await audit(db,req.user.id,"INTERNAL_TRANSFER_REVERSED","Transaction "+original.reference+" reversed as "+reversalRef+"; "+reason);
    });
    res.json({ok:true,reference:reversalRef});
  }));

  router.get("/admin/audit", current, admin, wrap(async (req,res) => {
    const r=await pool.query("SELECT a.*,u.name AS actor_name,u.email AS actor_email FROM public.audit_logs a LEFT JOIN public.users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 500");
    res.json(r.rows);
  }));

  router.get("/admin/ledger", current, admin, wrap(async (req,res) => {
    const r=await pool.query("SELECT t.reference,t.currency,t.amount_cents,t.type,t.status,t.created_at,lp.direction,lp.amount_cents AS posting_amount,w.currency AS wallet_currency,w.user_id,sw.currency AS system_currency FROM public.ledger_postings lp JOIN public.transactions t ON t.id=lp.transaction_id LEFT JOIN public.wallets w ON w.id=lp.wallet_id LEFT JOIN public.system_wallets sw ON sw.id=lp.system_wallet_id ORDER BY lp.id DESC LIMIT 1000");
    res.json(r.rows.map(x=>Object.assign({},x,{amount:money(x.posting_amount)})));
  }));

  router.get("/admin/transactions/:id/status-history", current, admin, wrap(async (req,res) => {
    const id=Number(req.params.id);
    if (!Number.isSafeInteger(id) || id<=0) return fail(res,400,"Invalid transaction id.");
    const exists=await pool.query("SELECT id FROM public.transactions WHERE id=$1",[id]);
    if (!exists.rowCount) return fail(res,404,"Transaction not found.");
    const r=await pool.query("SELECT h.*,u.name AS actor_name,u.email AS actor_email,u.role AS actor_role FROM public.transaction_status_history h LEFT JOIN public.users u ON u.id=h.changed_by WHERE h.transaction_id=$1 ORDER BY h.id DESC",[id]);
    res.json(r.rows);
  }));


  // Administrator Web Push subscriptions (one subscription per browser/device).
  router.get("/push/vapid-public-key", current, (req,res) => {
    const config=vapidConfig();
    if(!config)return fail(res,503,"Administrator push alerts are not configured on this server yet.");
    res.setHeader("Cache-Control","no-store");
    res.json({publicKey:config.publicKey});
  });
  router.post("/push/subscribe", current, admin, wrap(async(req,res)=>{
    const sub=req.body.subscription||req.body;
    const endpoint=clean(sub.endpoint,2048), p256dh=clean(sub.keys?.p256dh,256), auth=clean(sub.keys?.auth,256);
    let validEndpoint=false;
    try{validEndpoint=new URL(endpoint).protocol==="https:"}catch{}
    if(!validEndpoint||p256dh.length<40||auth.length<16)return fail(res,400,"The browser returned an invalid push subscription.");
    await ensurePushSchema(pool);
    await pool.query(`INSERT INTO public.admin_push_subscriptions(admin_user_id,endpoint,p256dh,auth,user_agent)
      VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(endpoint) DO UPDATE SET admin_user_id=EXCLUDED.admin_user_id,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth,user_agent=EXCLUDED.user_agent`,
      [req.user.id,endpoint,p256dh,auth,clean(req.get("user-agent"),500)]);
    res.status(201).json({ok:true,message:"Push alerts are enabled on this device."});
  }));
  router.delete("/push/subscribe", current, admin, wrap(async(req,res)=>{
    const endpoint=clean(req.body.endpoint,2048);
    if(endpoint){await ensurePushSchema(pool);await pool.query("DELETE FROM public.admin_push_subscriptions WHERE admin_user_id=$1 AND endpoint=$2",[req.user.id,endpoint]);}
    res.json({ok:true});
  }));

  router.post("/push/customer-subscribe", current, wrap(async(req,res)=>{
    const sub=req.body.subscription||req.body;
    const endpoint=clean(sub.endpoint,2048),p256dh=clean(sub.keys?.p256dh,256),auth=clean(sub.keys?.auth,256);
    let validEndpoint=false;try{validEndpoint=new URL(endpoint).protocol==="https:"}catch{}
    if(!validEndpoint||p256dh.length<40||auth.length<16)return fail(res,400,"The browser returned an invalid push subscription.");
    await ensureCustomerSchema(pool);
    await pool.query(`INSERT INTO public.customer_push_subscriptions(user_id,endpoint,p256dh,auth,user_agent)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(endpoint) DO UPDATE SET user_id=EXCLUDED.user_id,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth,user_agent=EXCLUDED.user_agent`,
      [req.user.id,endpoint,p256dh,auth,clean(req.get("user-agent"),500)]);
    res.status(201).json({ok:true,message:"Customer push notifications are enabled on this device."});
  }));
  router.delete("/push/customer-subscribe", current, wrap(async(req,res)=>{
    const endpoint=clean(req.body.endpoint,2048);
    if(endpoint){await ensureCustomerSchema(pool);await pool.query("DELETE FROM public.customer_push_subscriptions WHERE user_id=$1 AND endpoint=$2",[req.user.id,endpoint]);}
    res.json({ok:true});
  }));
  router.post("/push/test", current, admin, wrap(async(req,res)=>{
    const result=await sendAdminPush(pool,{title:"DUTSTAR BANK test alert",body:"Push notifications are working on this administrator device.",page:"Support",tag:"dutstar-admin-push-test-"+Date.now(),category:"systemAlerts"});
    if(!result.configured)return fail(res,503,"Push is not configured. Check the VAPID public/private key pair in Railway.");
    if(result.skipped)return fail(res,409,"Administrator push alerts are disabled in Admin Settings.");
    if(!result.subscriptions)return fail(res,409,"No administrator devices are enrolled. Select Enable alerts on the admin device first.");
    if(!result.sent)return fail(res,502,"No push provider accepted the test alert. Check the device subscription and server logs.");
    res.json({ok:true,...result,message:"Test alert accepted by "+result.sent+" administrator device(s)."});
  }));

  // Public guest support: email recipients can start and continue a conversation without a DUTSTAR account.
  const publicSupportLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false });
  const supportTokenHash = token => crypto.createHash("sha256").update(String(token)).digest("hex");
  router.post("/support/public/conversations", publicSupportLimiter, wrap(async (req,res) => {
    const name=clean(req.body.name,100), email=clean(req.body.email,254).toLowerCase();
    const subject=clean(req.body.subject,120), message=clean(req.body.message,4000);
    if(name.length<2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || subject.length<3 || message.length<1)
      return fail(res,400,"Enter your name, a valid email address, subject and message.");
    const token=crypto.randomBytes(32).toString("base64url");
    const conversation=await tx(async db=>{
      const c=(await db.query("INSERT INTO public.support_conversations(user_id,subject,guest_name,guest_email,guest_access_token_hash) VALUES(NULL,$1,$2,$3,$4) RETURNING id,subject,status,created_at,last_message_at",[subject,name,email,supportTokenHash(token)])).rows[0];
      await db.query("INSERT INTO public.support_messages(conversation_id,sender_id,sender_label,message) VALUES($1,NULL,$2,$3)",[c.id,"Guest · "+name,message]);
      return c;
    });
    sendAdminPush(pool,{title:"New customer support request",body:"A visitor submitted a new support request. Open Admin Support to respond.",page:"Support",tag:"support-"+conversation.id,category:"supportMessages"}).catch(()=>{});
    res.status(201).json({ok:true,conversation,accessToken:token,message:"Your support conversation is open. Keep this secure link to return to it."});
  }));
  router.get("/support/public/conversations/:id/messages", publicSupportLimiter, wrap(async(req,res)=>{
    const id=Number(req.params.id),token=String(req.get("x-support-token")||"");
    if(!Number.isSafeInteger(id)||id<=0||token.length<32)return fail(res,404,"Support conversation not found.");
    const c=(await pool.query("SELECT id,subject,status,created_at,last_message_at FROM public.support_conversations WHERE id=$1 AND user_id IS NULL AND guest_access_token_hash=$2",[id,supportTokenHash(token)])).rows[0];
    if(!c)return fail(res,404,"Support conversation not found.");
    const messages=await pool.query("SELECT m.id,m.message,m.created_at,COALESCE(m.sender_label,u.name,'DUTSTAR Support') AS sender_name,COALESCE(u.role,'guest') AS sender_role FROM public.support_messages m LEFT JOIN public.users u ON u.id=m.sender_id WHERE m.conversation_id=$1 ORDER BY m.id",[id]);
    res.json({conversation:c,messages:messages.rows});
  }));
  router.post("/support/public/conversations/:id/messages", publicSupportLimiter, wrap(async(req,res)=>{
    const id=Number(req.params.id),token=String(req.get("x-support-token")||""),message=clean(req.body.message,4000);
    if(!Number.isSafeInteger(id)||id<=0||token.length<32)return fail(res,404,"Support conversation not found.");
    if(!message)return fail(res,400,"Enter a message before sending.");
    const c=(await pool.query("SELECT id FROM public.support_conversations WHERE id=$1 AND user_id IS NULL AND guest_access_token_hash=$2 AND status<>'closed'",[id,supportTokenHash(token)])).rows[0];
    if(!c)return fail(res,404,"This conversation is unavailable or closed.");
    const saved=await tx(async db=>{
      const m=(await db.query("INSERT INTO public.support_messages(conversation_id,sender_id,sender_label,message) VALUES($1,NULL,'Guest',$2) RETURNING id,message,created_at,sender_label AS sender_name",[id,message])).rows[0];
      await db.query("UPDATE public.support_conversations SET last_message_at=now(),status='pending' WHERE id=$1",[id]);
      return m;
    });
    sendAdminPush(pool,{title:"New guest support message",body:"A visitor replied to a support conversation. Open Admin Support to respond.",page:"Support",tag:"support-"+id,category:"supportReplies"}).catch(()=>{});
    res.status(201).json(saved);
  }));

  router.get("/support/conversations", current, wrap(async (req,res) => {
    const r=await pool.query("SELECT c.*, (SELECT message FROM public.support_messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_message FROM public.support_conversations c WHERE c.user_id=$1 ORDER BY c.last_message_at DESC",[req.user.id]);
    res.json(r.rows);
  }));

  router.post("/support/conversations", current, wrap(async (req,res) => {
    const p=await readAdminSettings();if(!p.permissions.customerSelfService||!p.permissions.supportAccess)return fail(res,403,"Customer support self-service is disabled by the administrator.");
    const subject=clean(req.body.subject,120), message=clean(req.body.message,4000);
    if(subject.length<3 || message.length<1) return fail(res,400,"Enter a subject and message.");
    const result=await tx(async db=>{
      const c=(await db.query("INSERT INTO public.support_conversations(user_id,subject) VALUES($1,$2) RETURNING *",[req.user.id,subject])).rows[0];
      const m=(await db.query("INSERT INTO public.support_messages(conversation_id,sender_id,message) VALUES($1,$2,$3) RETURNING *",[c.id,req.user.id,message])).rows[0];
      await audit(db,req.user.id,"SUPPORT_CONVERSATION_CREATED","Conversation "+c.id+" created.");
      return {conversation:c,message:m};
    });
    sendAdminPush(pool,{title:"New customer support request",body:"A signed-in customer opened a support conversation. Open Admin Support to respond.",page:"Support",tag:"support-"+result.conversation.id,category:"supportMessages"}).catch(()=>{});
    res.status(201).json(result);
  }));

  router.get("/support/conversations/:id/messages", current, wrap(async (req,res) => {
    const id=Number(req.params.id);
    const c=(await pool.query("SELECT id,user_id FROM public.support_conversations WHERE id=$1",[id])).rows[0];
    if(!c || (c.user_id!==req.user.id && !["super_admin","staff_admin"].includes(req.user.role))) return fail(res,404,"Conversation not found.");
    const r=await pool.query("SELECT m.*,COALESCE(m.sender_label,u.name,'DUTSTAR Support') AS sender_name,COALESCE(u.role,'guest') AS sender_role FROM public.support_messages m LEFT JOIN public.users u ON u.id=m.sender_id WHERE m.conversation_id=$1 ORDER BY m.id",[id]);
    res.json(r.rows);
  }));

  router.post("/support/conversations/:id/messages", current, wrap(async (req,res) => {
    const id=Number(req.params.id), message=clean(req.body.message,4000);
    if(!message) return fail(res,400,"Message cannot be empty.");
    const c=(await pool.query("SELECT * FROM public.support_conversations WHERE id=$1",[id])).rows[0];
    if(!c || (c.user_id!==req.user.id && !["super_admin","staff_admin"].includes(req.user.role))) return fail(res,404,"Conversation not found.");
    const result=await tx(async db=>{
      const m=(await db.query("INSERT INTO public.support_messages(conversation_id,sender_id,message) VALUES($1,$2,$3) RETURNING *",[id,req.user.id,message])).rows[0];
      await db.query("UPDATE public.support_conversations SET last_message_at=now(),status=CASE WHEN $2 THEN 'pending' ELSE 'open' END WHERE id=$1",[id,req.user.role==="customer"]);
      await audit(db,req.user.id,"SUPPORT_MESSAGE_SENT","Message added to conversation "+id);
      return m;
    });
    if(req.user.role==="customer") sendAdminPush(pool,{title:"New customer support message",body:"A customer replied to a support conversation. Open Admin Support to respond.",page:"Support",tag:"support-"+id,category:"supportReplies"}).catch(()=>{});
    res.status(201).json(result);
  }));

  router.get("/admin/support/conversations", current, admin, wrap(async (req,res) => {
    const r=await pool.query("SELECT c.*,COALESCE(u.name,c.guest_name,'Guest visitor') AS customer_name,COALESCE(u.email,c.guest_email) AS email,u.account_no FROM public.support_conversations c LEFT JOIN public.users u ON u.id=c.user_id ORDER BY c.last_message_at DESC LIMIT 500");
    res.json(r.rows);
  }));

  router.patch("/admin/support/conversations/:id", current, admin, wrap(async (req,res) => {
    const status=clean(req.body.status,20);
    if(!["open","pending","closed"].includes(status)) return fail(res,400,"Invalid support status.");
    const r=await pool.query("UPDATE public.support_conversations SET status=$1,assigned_to=$2 WHERE id=$3 RETURNING *",[status,req.user.id,Number(req.params.id)]);
    if(!r.rowCount) return fail(res,404,"Conversation not found.");
    await audit(pool,req.user.id,"SUPPORT_STATUS_CHANGED","Conversation "+req.params.id+" set to "+status);
    res.json(r.rows[0]);
  }));


  const vaultModes={1:{name:"Essential",amount:500000,features:["Protected private vault","Account overview","Vault security settings","International transfer access"]},2:{name:"Plus",amount:950000,features:["All Essential features","Customer wallet freeze and unfreeze","Outgoing transfer controls","International transfer access","Custom sender name for international transfers"]},3:{name:"Professional",amount:1400000,features:["All Plus features","Paystack-verified wallet funding access","Transaction review and correction requests","International transfer access","Custom sender name for international transfers","Recipient email alerts for international transfers","Custom recipient email notification templates"]},4:{name:"Premium",amount:2900000,features:["All Professional features","Advanced wallet controls","Extended audit history","Priority support","International transfer access","Custom sender name for international transfers","Recipient email alerts for international transfers","Custom recipient email notification templates"]}};
  async function activeVaultMode(uid){
    const r=await pool.query("SELECT mode,starts_at,expires_at,status FROM public.vault_mode_subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=now() AND expires_at>now() ORDER BY mode DESC,expires_at DESC LIMIT 1",[uid]);
    return r.rows[0]||null;
  }
  router.get("/vault/mode-status",current,wrap(async(req,res)=>{
    const mode=await activeVaultMode(req.user.id);
    res.json({active:!!mode,mode:mode?Number(mode.mode):0,startsAt:mode?.starts_at||null,expiresAt:mode?.expires_at||null,recipientEmailEnabled:!!mode&&[3,4].includes(Number(mode.mode))});
  }));



  const ensureVaultMailboxSchema=async()=>{await pool.query("CREATE TABLE IF NOT EXISTS public.vault_mailbox_addresses(id bigserial PRIMARY KEY,user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,local_part text NOT NULL UNIQUE,created_at timestamptz NOT NULL DEFAULT now())");await pool.query("CREATE TABLE IF NOT EXISTS public.vault_mailbox_messages(id bigserial PRIMARY KEY,user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,direction text NOT NULL CHECK(direction IN ('inbound','outbound')),from_email text NOT NULL,to_emails jsonb NOT NULL DEFAULT '[]'::jsonb,subject text NOT NULL DEFAULT '(no subject)',text_body text NOT NULL DEFAULT '',provider_message_id text UNIQUE,is_read boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now())");await pool.query("CREATE INDEX IF NOT EXISTS vault_mailbox_user_date_idx ON public.vault_mailbox_messages(user_id,created_at DESC)");await pool.query("CREATE TABLE IF NOT EXISTS public.vault_email_daily_usage(user_id bigint NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,mode integer NOT NULL,usage_date date NOT NULL,sent_count integer NOT NULL DEFAULT 0,PRIMARY KEY(user_id,mode,usage_date))")};
  const requireVaultMailbox=async(req,res)=>{const mode=await activeVaultMode(req.user.id);const policy=await readAdminSettings();if(!mode||![3,4].includes(Number(mode.mode))||!policy.vault["mode"+Number(mode.mode)]||!policy.vault.modeEmailAlerts){fail(res,403,"Vault Mailbox is available only with an active MODE 3 or MODE 4 subscription.");return null}if(!req.session.vaultUnlockedAt||(Date.now()-req.session.vaultUnlockedAt>10*60*1000&&!(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil))){fail(res,423,"Unlock your Private Vault to access Vault Mailbox.");return null}return mode};
  router.get("/vault/mailbox",current,wrap(async(req,res)=>{const mode=await requireVaultMailbox(req,res);if(!mode)return;await ensureVaultMailboxSchema();const [addresses,messages,usage]=await Promise.all([pool.query("SELECT id,local_part,local_part||'@dutstar.online' AS email,created_at FROM public.vault_mailbox_addresses WHERE user_id=$1 ORDER BY id",[req.user.id]),pool.query("SELECT id,direction,from_email,to_emails,subject,left(text_body,240) AS preview,is_read,created_at FROM public.vault_mailbox_messages WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",[req.user.id]),pool.query("SELECT sent_count FROM public.vault_email_daily_usage WHERE user_id=$1 AND mode=$2 AND usage_date=current_date",[req.user.id,Number(mode.mode)])]);const settings=await readAdminSettings();res.json({mode:Number(mode.mode),addresses:addresses.rows,messages:messages.rows,dailyLimit:settings.emailLimits["mode"+mode.mode],sentToday:Number(usage.rows[0]?.sent_count||0)})}));
  router.post("/vault/mailbox/addresses",current,wrap(async(req,res)=>{const mode=await requireVaultMailbox(req,res);if(!mode)return;await ensureVaultMailboxSchema();const local=clean(req.body.localPart,32).toLowerCase();if(!/^[a-z0-9](?:[a-z0-9._-]{0,22}[a-z0-9])?$/.test(local)||local.includes(".."))return fail(res,400,"Use 2–24 lowercase letters, numbers, dots, underscores or hyphens for the sender name.");const existing=await pool.query("SELECT count(*)::int AS n FROM public.vault_mailbox_addresses WHERE user_id=$1",[req.user.id]);if(existing.rows[0].n>=2)return fail(res,409,"You can register up to two custom @dutstar.online sender addresses.");try{const row=(await pool.query("INSERT INTO public.vault_mailbox_addresses(user_id,local_part) VALUES($1,$2) RETURNING id,local_part,local_part||'@dutstar.online' AS email,created_at",[req.user.id,local])).rows[0];await audit(pool,req.user.id,"VAULT_MAILBOX_ADDRESS_CREATED","Created custom Vault mailbox address "+local+"@dutstar.online");res.status(201).json(row)}catch(e){if(e.code==="23505")return fail(res,409,"That sender address is already in use.");throw e}}));
  router.delete("/vault/mailbox/addresses/:id",current,wrap(async(req,res)=>{const mode=await requireVaultMailbox(req,res);if(!mode)return;await ensureVaultMailboxSchema();const r=await pool.query("DELETE FROM public.vault_mailbox_addresses WHERE id=$1 AND user_id=$2 RETURNING id",[Number(req.params.id),req.user.id]);if(!r.rowCount)return fail(res,404,"Sender address not found.");res.json({ok:true})}));
  router.get("/vault/mailbox/:id",current,wrap(async(req,res)=>{const mode=await requireVaultMailbox(req,res);if(!mode)return;await ensureVaultMailboxSchema();const row=(await pool.query("SELECT * FROM public.vault_mailbox_messages WHERE id=$1 AND user_id=$2",[Number(req.params.id),req.user.id])).rows[0];if(!row)return fail(res,404,"Message not found.");if(!row.is_read)await pool.query("UPDATE public.vault_mailbox_messages SET is_read=true WHERE id=$1 AND user_id=$2",[row.id,req.user.id]);res.json(row)}));
  router.post("/vault/mailbox/send",current,wrap(async(req,res)=>{const mode=await requireVaultMailbox(req,res);if(!mode)return;await ensureVaultMailboxSchema();const settings=await readAdminSettings(),level=Number(mode.mode),limit=settings.emailLimits["mode"+level];if(limit<=0)return fail(res,403,"Custom email sending is disabled for your current MODE.");const fromId=Number(req.body.addressId),address=(await pool.query("SELECT local_part FROM public.vault_mailbox_addresses WHERE id=$1 AND user_id=$2",[fromId,req.user.id])).rows[0];if(!address)return fail(res,403,"Choose one of your registered DUTSTAR sender addresses.");const to=String(req.body.to||"").trim().toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))return fail(res,400,"Enter a valid recipient email address.");const subject=clean(req.body.subject,180),body=String(req.body.message||"").trim();if(!subject||!body||body.length>10000)return fail(res,400,"Enter a subject and a message of up to 10,000 characters.");if(!process.env.RESEND_API_KEY)return fail(res,503,"Email delivery is not configured.");const client=await pool.connect();try{await client.query("BEGIN");const usage=(await client.query("INSERT INTO public.vault_email_daily_usage(user_id,mode,usage_date,sent_count) VALUES($1,$2,current_date,0) ON CONFLICT(user_id,mode,usage_date) DO UPDATE SET sent_count=public.vault_email_daily_usage.sent_count RETURNING sent_count",[req.user.id,level])).rows[0];if(Number(usage.sent_count)>=limit){await client.query("ROLLBACK");return fail(res,429,"You have reached your MODE "+level+" daily email limit of "+limit+".")}await client.query("UPDATE public.vault_email_daily_usage SET sent_count=sent_count+1 WHERE user_id=$1 AND mode=$2 AND usage_date=current_date",[req.user.id,level]);await client.query("COMMIT")}catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}const from=address.local_part+"@dutstar.online";try{const response=await fetch("https://api.resend.com/emails",{method:"POST",headers:{Authorization:"Bearer "+process.env.RESEND_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({from:"DUTSTAR BANK <"+from+">",to:[to],subject,text:body,reply_to:from}),signal:AbortSignal.timeout(20000)});const result=await response.json().catch(()=>({}));if(!response.ok||!result.id)throw new Error(result.message||"Email provider rejected the message.");const row=(await pool.query("INSERT INTO public.vault_mailbox_messages(user_id,direction,from_email,to_emails,subject,text_body,provider_message_id) VALUES($1,'outbound',$2,$3::jsonb,$4,$5,$6) RETURNING id",[req.user.id,from,JSON.stringify([to]),subject,body,result.id])).rows[0];res.json({ok:true,id:row.id})}catch(e){await pool.query("UPDATE public.vault_email_daily_usage SET sent_count=GREATEST(0,sent_count-1) WHERE user_id=$1 AND mode=$2 AND usage_date=current_date",[req.user.id,level]);throw e}}));
  const fundingFxSchemaReady=pool.query("ALTER TABLE public.ledger_requests ADD COLUMN IF NOT EXISTS usd_equivalent_cents bigint, ADD COLUMN IF NOT EXISTS usd_fx_rate numeric(24,12), ADD COLUMN IF NOT EXISTS usd_fx_rate_date date").catch(error=>{console.error("Vault funding FX schema update failed:",error.message);throw error;});
  const frankfurterBaseUrl=(process.env.FRANKFURTER_API_BASE_URL||"https://api.frankfurter.dev/v2").trim().replace(/\/+$/,"");
  const frankfurterTimeoutMs=Math.min(30000,Math.max(1000,Number(process.env.FRANKFURTER_REQUEST_TIMEOUT_MS)||8000));
  const frankfurterRateCacheTtlMs=Math.min(86400000,Math.max(0,Number(process.env.FRANKFURTER_RATE_CACHE_TTL_MS)||1800000));
  const frankfurterCurrencyCacheTtlMs=Math.min(604800000,Math.max(60000,Number(process.env.FRANKFURTER_CURRENCY_CACHE_TTL_MS)||21600000));
  const frankfurterFallbackCacheTtlMs=900000;
  // Shared Frankfurter v2 rate fetcher used by funding and international transfers.
  const frankfurterRateCache=new Map();
  const frankfurterRateRequests=new Map();
  async function fetchFrankfurterRate(baseCurrency,quoteCurrency){
    const base=clean(baseCurrency,3).toUpperCase(),quote=clean(quoteCurrency,3).toUpperCase();
    if(!/^[A-Z]{3}$/.test(base)||!/^[A-Z]{3}$/.test(quote))throw new Error("FRANKFURTER_INVALID_CURRENCY_PAIR");
    if(base===quote)return {rate:1,date:new Date().toISOString().slice(0,10),source:"identity"};
    const key=base+":"+quote,cached=frankfurterRateCache.get(key);
    if(cached&&cached.expires>Date.now())return cached.value;
    if(frankfurterRateRequests.has(key))return frankfurterRateRequests.get(key);
    const request=(async()=>{
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),frankfurterTimeoutMs);
      try{
        const url=frankfurterBaseUrl+"/rate/"+encodeURIComponent(base)+"/"+encodeURIComponent(quote);
        const response=await fetch(url,{method:"GET",headers:{Accept:"application/json"},signal:controller.signal});
        if(!response.ok)throw new Error("FRANKFURTER_HTTP_"+response.status);
        const data=await response.json(),rate=Number(data&&data.rate);
        if(!data||String(data.base||"").toUpperCase()!==base||String(data.quote||"").toUpperCase()!==quote||!Number.isFinite(rate)||rate<=0||typeof data.date!=="string"||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(data.date))throw new Error("FRANKFURTER_INVALID_RATE_RESPONSE");
        const value={rate,date:data.date,source:"Frankfurter"};
        frankfurterRateCache.set(key,{value,expires:Date.now()+frankfurterRateCacheTtlMs});
        return value;
      }catch(error){
        if(error&&error.name==="AbortError")throw new Error("FRANKFURTER_TIMEOUT");
        throw error;
      }finally{
        clearTimeout(timer);
        frankfurterRateRequests.delete(key);
      }
    })();
    frankfurterRateRequests.set(key,request);
    return request;
  }
  async function frankfurterToUsd(currency){
    return fetchFrankfurterRate(clean(currency,3).toUpperCase(),"USD");
  }
  const internationalFxCache=frankfurterRateCache;
  let internationalCurrenciesCache=null;
  const fallbackInternationalCurrencies=[
    ["AUD","Australian dollar"],["BGN","Bulgarian lev"],["BRL","Brazilian real"],["CAD","Canadian dollar"],["CHF","Swiss franc"],["CNY","Chinese yuan"],["CZK","Czech koruna"],["DKK","Danish krone"],["EUR","Euro"],["GBP","Pound sterling"],["HKD","Hong Kong dollar"],["HUF","Hungarian forint"],["IDR","Indonesian rupiah"],["ILS","Israeli new shekel"],["INR","Indian rupee"],["ISK","Icelandic krona"],["JPY","Japanese yen"],["KRW","South Korean won"],["MXN","Mexican peso"],["MYR","Malaysian ringgit"],["NOK","Norwegian krone"],["NZD","New Zealand dollar"],["PHP","Philippine peso"],["PLN","Polish złoty"],["RON","Romanian leu"],["SEK","Swedish krona"],["SGD","Singapore dollar"],["THB","Thai baht"],["TRY","Turkish lira"],["USD","US dollar"],["ZAR","South African rand"]
  ].map(([code,name])=>({code,name}));
  async function getInternationalCurrencies(){
    if(internationalCurrenciesCache&&internationalCurrenciesCache.expires>Date.now())return internationalCurrenciesCache.value;
    const stale=internationalCurrenciesCache?.value||null;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),frankfurterTimeoutMs);
    try{
      const response=await fetch(frankfurterBaseUrl+"/currencies?scope=all",{headers:{Accept:"application/json"},signal:controller.signal});
      if(!response.ok)throw new Error("FRANKFURTER_CURRENCIES_HTTP_"+response.status);
      const data=await response.json();
      if(!Array.isArray(data)||!data.length)throw new Error("FRANKFURTER_CURRENCIES_INVALID");
      const value=data.map(item=>({code:String(item.iso_code||item.currency||item.code||"").toUpperCase(),name:String(item.name||item.iso_code||item.currency||item.code||"")})).filter(item=>/^[A-Z]{3}$/.test(item.code));
      if(!value.length)throw new Error("FRANKFURTER_CURRENCIES_EMPTY");
      internationalCurrenciesCache={value,expires:Date.now()+frankfurterCurrencyCacheTtlMs};
      return value;
    }catch(error){
      console.error("Frankfurter currency catalogue unavailable; using cached/fallback list:",error.message);
      const value=stale||fallbackInternationalCurrencies;
      internationalCurrenciesCache={value,expires:Date.now()+frankfurterFallbackCacheTtlMs};
      return value;
    }finally{clearTimeout(timer)}
  }
  async function internationalFxRate(from,to){
    const base=clean(from,3).toUpperCase(),quote=clean(to,3).toUpperCase();
    if(!currencies.includes(base))throw new Error("Choose a supported origin wallet currency.");
    const supported=await getInternationalCurrencies();
    if(!supported.some(item=>item.code===quote))throw new Error("The selected destination currency is not currently covered by the exchange-rate catalogue.");
    try{return await fetchFrankfurterRate(base,quote)}
    catch(directError){
      // Some providers publish a currency only against USD. Build a validated cross-rate
      // from the two USD legs before treating the destination pair as unavailable.
      if(base==="USD"||quote==="USD")throw directError;
      try{
        const [baseToUsd,usdToQuote]=await Promise.all([fetchFrankfurterRate(base,"USD"),fetchFrankfurterRate("USD",quote)]);
        const rate=Number(baseToUsd.rate)*Number(usdToQuote.rate);
        if(!Number.isFinite(rate)||rate<=0)throw new Error("FRANKFURTER_INVALID_CROSS_RATE");
        return {rate,date:baseToUsd.date<usdToQuote.date?baseToUsd.date:usdToQuote.date,source:"Frankfurter USD cross-rate"};
      }catch(crossError){
        // Last-resort daily reference fallback for ISO currencies not covered by Frankfurter.
        // Frankfurter remains the preferred source whenever its direct or USD cross-rate exists.
        try{
          const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),frankfurterTimeoutMs);
          let fallbackData;
          try{
            const fallback=await fetch("https://open.er-api.com/v6/latest/USD",{headers:{Accept:"application/json"},signal:controller.signal});
            if(!fallback.ok)throw new Error("FX_FALLBACK_HTTP_"+fallback.status);
            fallbackData=await fallback.json();
          }finally{clearTimeout(timer)}
          const rates=fallbackData&&fallbackData.rates||{};
          const usdToBase=base==="USD"?1:Number(rates[base]),usdToQuote=quote==="USD"?1:Number(rates[quote]);
          if(fallbackData.result!=="success"||!Number.isFinite(usdToBase)||usdToBase<=0||!Number.isFinite(usdToQuote)||usdToQuote<=0)throw new Error("FX_FALLBACK_PAIR_UNAVAILABLE");
          const rate=usdToQuote/usdToBase,timestamp=Number(fallbackData.time_last_update_unix||0);
          const date=timestamp?new Date(timestamp*1000).toISOString().slice(0,10):new Date().toISOString().slice(0,10);
          return {rate,date,source:"ExchangeRate-API USD cross-rate (fallback)"};
        }catch(fallbackError){
          console.error("Frankfurter and fallback FX lookups failed:",directError.message,crossError.message,fallbackError.message);
          throw fallbackError;
        }
      }
    }
  }
  const modeFundingCapsCents={1:15000000,2:35000000,3:150000000};
  router.get("/vault/funding-quote",current,wrap(async(req,res)=>{
    const currency=clean(req.query.currency,3).toUpperCase(),amount=Number(req.query.amount||0);
    if(!currencies.includes(currency)||!Number.isFinite(amount)||amount<=0||amount>1000000000)return fail(res,400,"Choose a supported wallet currency and valid amount.");
    await fundingFxSchemaReady;
    let fx;
    try{fx=await frankfurterToUsd(currency)}catch(error){console.error("Frankfurter funding quote unavailable:",error.message);return fail(res,503,"The exchange-rate service is temporarily unavailable. Funding limit checks cannot be completed right now.");}
    const usdEquivalentCents=Math.round(toCents(amount)*fx.rate);
    res.json({currency,amount:Number(amount.toFixed(2)),baseCurrency:"USD",usdEquivalent:Number((usdEquivalentCents/100).toFixed(2)),rate:fx.rate,rateDate:fx.date,source:fx.source});
  }));
  router.post("/vault/funding-requests",current,wrap(async(req,res)=>{
    const currency=clean(req.body.currency,3).toUpperCase(),type=clean(req.body.type,20),description=clean(req.body.description,240),activityAt=new Date(req.body.activityAt),amount=Number(req.body.amount);
    if(!currencies.includes(currency)||!validAmount(amount)||!["credit_review","debit_review"].includes(type)||description.length<3||!req.body.activityAt||Number.isNaN(activityAt.getTime()))return fail(res,400,"Provide a valid wallet currency, credit/debit action, amount, description and activity date.");
    if(!req.session.vaultUnlockedAt||(Date.now()-req.session.vaultUnlockedAt>10*60*1000&&!(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil)))return fail(res,423,"Unlock your Private Vault before submitting a funding request.");
    if(await activeRestriction(pool,req.user.id,"vault_access")||await activeRestriction(pool,req.user.id,"wallet_access"))return fail(res,403,"Wallet funding is restricted. Contact support.");
    await fundingFxSchemaReady;
    const mode=await activeVaultMode(req.user.id);
    if(!mode)return fail(res,403,"An active Vault Mode is required to submit wallet funding requests.");
    const wallet=(await pool.query("SELECT id,balance_cents FROM public.wallets WHERE user_id=$1 AND currency=$2 AND status='active' LIMIT 1",[req.user.id,currency])).rows[0];
    if(!wallet)return fail(res,404,"No active wallet was found for the selected currency.");
    const value=toCents(amount);
    if(type==="debit_review"&&Number(wallet.balance_cents)<=0)return fail(res,409,"Your selected wallet has no positive available balance to debit.");
    if(type==="debit_review"&&Number(wallet.balance_cents)<value)return fail(res,409,"The debit amount exceeds your available wallet balance.");
    let fx=null,usdEquivalentCents=null;
    if(type==="credit_review"&&Number(mode.mode)<4){
      try{fx=await frankfurterToUsd(currency)}catch(error){console.error("Frankfurter funding limit check failed:",error.message);return fail(res,503,"Frankfurter exchange rates are unavailable. Your funding request was not submitted; please try again later.");}
      usdEquivalentCents=Math.round(value*fx.rate);
    }
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1::bigint)",[Number(req.user.id)]);
      const freshMode=(await client.query("SELECT mode,starts_at,expires_at,status FROM public.vault_mode_subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=now() AND expires_at>now() ORDER BY mode DESC,expires_at DESC LIMIT 1 FOR SHARE",[req.user.id])).rows[0];
      if(!freshMode){await client.query("ROLLBACK");return fail(res,403,"An active Vault Mode is required to submit wallet funding requests.");}
      const ref=reference(),requestDescription="Activity date: "+activityAt.toISOString()+" · "+description;
      if(type==="credit_review"&&Number(freshMode.mode)<4){
        const maxCurrencies=Number(freshMode.mode)>=3?2:1;
        const existing=(await client.query("SELECT id,currency,amount_cents,usd_equivalent_cents FROM public.ledger_requests WHERE user_id=$1 AND request_type='credit_review' AND status IN ('pending','approved') AND created_at >= $2 ORDER BY id FOR UPDATE",[req.user.id,freshMode.starts_at])).rows;
        const eligible=new Set(existing.map(x=>x.currency));eligible.add(currency);
        if(eligible.size>maxCurrencies){await client.query("ROLLBACK");return fail(res,403,"Your active Mode "+freshMode.mode+" allows funding in up to "+maxCurrencies+" wallet currency"+(maxCurrencies===1?"":"ies")+" per subscription period.");}
        let usedCents=0;
        for(const item of existing){
          let stored=Number(item.usd_equivalent_cents||0);
          if(!stored){
            const historicalFx=await frankfurterToUsd(item.currency);
            stored=Math.round(Number(item.amount_cents)*historicalFx.rate);
            await client.query("UPDATE public.ledger_requests SET usd_equivalent_cents=$1,usd_fx_rate=$2,usd_fx_rate_date=$3 WHERE id=$4",[stored,historicalFx.rate,historicalFx.date,item.id]);
          }
          usedCents+=stored;
        }
        const cap=modeFundingCapsCents[Number(freshMode.mode)];
        if(cap!==undefined&&usedCents+usdEquivalentCents>cap){await client.query("ROLLBACK");return fail(res,403,"This credit exceeds your Mode "+freshMode.mode+" aggregate funding allowance. Used: $"+(usedCents/100).toFixed(2)+"; requested: $"+(usdEquivalentCents/100).toFixed(2)+"; limit: $"+(cap/100).toFixed(2)+".");}
      }
      const credit=type==="credit_review";
      let transactionId=null,transactionRef=null,row;
      const walletLocked=(await client.query("SELECT id,balance_cents FROM public.wallets WHERE user_id=$1 AND currency=$2 AND status='active' FOR UPDATE",[req.user.id,currency])).rows[0];
      const system=(await client.query("SELECT * FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[currency])).rows[0];
      if(!walletLocked||!system){await client.query("ROLLBACK");return fail(res,404,"The selected currency wallet is unavailable.");}
      if(!credit&&Number(walletLocked.balance_cents)<=0){await client.query("ROLLBACK");return fail(res,409,"Your selected wallet has no positive available balance to debit.");}
      if(!credit&&Number(walletLocked.balance_cents)<value){await client.query("ROLLBACK");return fail(res,409,"The debit amount exceeds your available wallet balance.");}
      const txRef=reference();
      const transactionType=credit?"sandbox_credit":"sandbox_debit";
      const transactionDescription=description;
      const metadata={channel:"dutstar_internal_sandbox_ledger",sandbox:true,external_settlement:false,activity_date:activityAt.toISOString(),posted_at:new Date().toISOString(),direction:credit?"credit":"debit",fx_base_currency:fx?"USD":null,fx_rate:fx?String(fx.rate):null,fx_rate_date:fx?fx.date:null,usd_equivalent_cents:usdEquivalentCents==null?null:String(usdEquivalentCents)};
      const tr=(await client.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata,created_at) VALUES($1,$2,$3,$4,$5,$6,'completed',$7,$8,$9,$10) RETURNING id",[txRef,credit?null:req.user.id,credit?req.user.id:null,currency,value,transactionType,transactionDescription,req.user.id,JSON.stringify(metadata),activityAt.toISOString()])).rows[0];
      transactionId=tr.id;transactionRef=txRef;
      if(credit){
        await client.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[value,walletLocked.id]);
        await client.query("UPDATE public.system_wallets SET balance_cents=balance_cents-$1 WHERE id=$2",[value,system.id]);
        await addPosting(client,tr.id,null,system.id,"debit",value);
        await addPosting(client,tr.id,walletLocked.id,null,"credit",value);
      }else{
        await client.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2",[value,walletLocked.id]);
        await client.query("UPDATE public.system_wallets SET balance_cents=balance_cents+$1 WHERE id=$2",[value,system.id]);
        await addPosting(client,tr.id,walletLocked.id,null,"debit",value);
        await addPosting(client,tr.id,null,system.id,"credit",value);
      }
      await client.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,$3)",[tr.id,req.user.id,"Internal sandbox ledger "+(credit?"credit":"debit")+" posted directly. "+description]);
      row=(await client.query("INSERT INTO public.ledger_requests(reference,user_id,currency,amount_cents,request_type,description,status,reviewed_by,review_note,reviewed_at,transaction_id,usd_equivalent_cents,usd_fx_rate,usd_fx_rate_date) VALUES($1,$2,$3,$4,$5,$6,'approved',$7,$8,now(),$9,$10,$11,$12) RETURNING id,reference,currency,amount_cents,request_type,status,description,created_at,usd_equivalent_cents,usd_fx_rate,usd_fx_rate_date",[ref,req.user.id,currency,value,type,requestDescription,req.user.id,"Directly posted from DUTSTAR internal sandbox ledger; no administrator review.",transactionId,usdEquivalentCents,fx&&fx.rate||null,fx&&fx.date||null])).rows[0];
      await audit(client,req.user.id,credit?"VAULT_SANDBOX_CREDIT_POSTED":"VAULT_SANDBOX_DEBIT_POSTED",type+" "+currency+" "+money(value)+(fx?" = USD "+money(usdEquivalentCents):"")+(credit?" directly credited":" directly debited")+" from DUTSTAR internal sandbox ledger. Transaction "+transactionRef+". Mode "+freshMode.mode+". Reference "+ref);
      await client.query("COMMIT");
      res.status(201).json(Object.assign({},row,{amount:money(row.amount_cents),usdEquivalent:row.usd_equivalent_cents==null?null:money(row.usd_equivalent_cents),fxRate:row.usd_fx_rate,fxRateDate:row.usd_fx_rate_date,transactionReference:transactionRef,sandbox:credit}));
    }catch(error){await client.query("ROLLBACK");throw error}finally{client.release()}
  }));
  async function retireAbandonedModeCheckouts(db=pool){
    const result=await db.query("UPDATE public.vault_mode_subscriptions SET status='expired',updated_at=now() WHERE status='pending' AND created_at<=now()-interval '5 minutes' RETURNING id");
    return result.rowCount||0;
  }
  const modeCheckoutExpiryTimer=setInterval(()=>retireAbandonedModeCheckouts().catch(()=>{}),30000);
  if(modeCheckoutExpiryTimer.unref)modeCheckoutExpiryTimer.unref();
  async function verifyPaystack(referenceValue){
    if(!process.env.PAYSTACK_SECRET_KEY)throw new Error("PAYSTACK_NOT_CONFIGURED");
    const response=await fetch("https://api.paystack.co/transaction/verify/"+encodeURIComponent(referenceValue),{headers:{Authorization:"Bearer "+process.env.PAYSTACK_SECRET_KEY}});
    const data=await response.json();
    if(!response.ok||!data.status||!data.data)throw new Error("PAYMENT_VERIFY_FAILED");
    return data.data;
  }
  async function activateModePayment(referenceValue,transaction){
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const pending=(await client.query("SELECT * FROM public.vault_mode_subscriptions WHERE paystack_reference=$1 FOR UPDATE",[referenceValue])).rows[0];
      if(!pending){await client.query("ROLLBACK");return false}
      if(pending.status==="active"){await client.query("COMMIT");return true}
      if(transaction.status!=="success"||transaction.currency!=="NGN"||Number(transaction.amount)!==Number(pending.amount_kobo)||String(transaction.reference)!==referenceValue||String(transaction.metadata&&transaction.metadata.user_id)!==String(pending.user_id)||Number(transaction.metadata&&transaction.metadata.mode)!==Number(pending.mode)){
        await client.query("UPDATE public.vault_mode_subscriptions SET status='failed',updated_at=now() WHERE id=$1",[pending.id]);
        await client.query("COMMIT");return false;
      }
      const start=new Date(),end=new Date(start.getTime()+30*24*60*60*1000);
      await client.query("UPDATE public.vault_mode_subscriptions SET status='expired',updated_at=now() WHERE user_id=$1 AND status='active' AND expires_at<=now()",[pending.user_id]);
      await client.query("UPDATE public.vault_mode_subscriptions SET status='active',starts_at=$2,expires_at=$3,paystack_transaction_id=$4,updated_at=now() WHERE id=$1",[pending.id,start,end,String(transaction.id)]);
      await client.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,'VAULT_MODE_PURCHASED',$2)",[pending.user_id,"Mode "+pending.mode+" activated through verified Paystack payment "+referenceValue]);
      await client.query("COMMIT");return true;
    }catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}
  }
  router.get("/vault/modes",current,wrap(async(req,res)=>{
    await retireAbandonedModeCheckouts();
    const currentMode=await activeVaultMode(req.user.id);
    const level=currentMode?Number(currentMode.mode):0,tier=({0:"Standard",1:"Silver",2:"Gold",3:"Platinum",4:"VIP"}[level]||"Standard"),tierLabel=({0:"Standard 💳",1:"Silver 🥈",2:"Gold 🥇",3:"Platinum 🏛️",4:"VIP 🔰"}[level]||"Standard 💳");
    const settings=await readAdminSettings();res.json({modes:Object.entries(vaultModes).filter(([id])=>settings.vault["mode"+id]).map(([id,m])=>({id:Number(id),name:m.name,amount:settings.vaultPricing["mode"+id]/100,features:m.features})),subscription:currentMode,accountTier:{level,name:tier,label:tierLabel}});
  }));
  router.patch("/vault/wallets/:id/controls",current,wrap(async(req,res)=>{
    if(!req.session.vaultUnlockedAt||(Date.now()-req.session.vaultUnlockedAt>10*60*1000&&!(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil)))return fail(res,423,"Unlock your Private Vault before changing wallet controls.");
    const mode=await activeVaultMode(req.user.id),level=mode?Number(mode.mode):0;if(!mode||level<1)return fail(res,403,"An active Vault Mode is required for customer wallet controls.");
    const walletId=Number(req.params.id),status=clean(req.body.status,20),transferEnabled=req.body.transferEnabled;
    if(!Number.isSafeInteger(walletId)||!["active","frozen"].includes(status)||typeof transferEnabled!=="boolean")return fail(res,400,"Provide valid wallet status and transfer control values.");
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const owned=(await client.query("SELECT id,status FROM public.wallets WHERE id=$1 AND user_id=$2 FOR UPDATE",[walletId,req.user.id])).rows[0];
      if(!owned){await client.query("ROLLBACK");return fail(res,404,"Wallet not found.");}
      if(level===1&&status!==owned.status){await client.query("ROLLBACK");return fail(res,403,"Mode 1 can manage outgoing transfers only. Wallet freeze controls require Mode 2 or higher.");}
      if(level>=2)await client.query("UPDATE public.wallets SET status=$1,updated_at=now() WHERE id=$2 AND user_id=$3",[status,walletId,req.user.id]);
      await client.query("INSERT INTO public.wallet_controls(wallet_id,transfer_enabled) VALUES($1,$2) ON CONFLICT(wallet_id) DO UPDATE SET transfer_enabled=EXCLUDED.transfer_enabled,updated_at=now()",[walletId,transferEnabled]);
      await audit(client,req.user.id,"CUSTOMER_VAULT_WALLET_CONTROL","Wallet "+walletId+" status "+status+", transfers "+(transferEnabled?"enabled":"disabled")+".");
      await client.query("COMMIT");
      res.json({ok:true,wallet:{id:walletId,status:level>=2?status:owned.status},transferEnabled});
    }catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}
  }));
  router.post("/vault/modes/checkout",current,wrap(async(req,res)=>{
    await retireAbandonedModeCheckouts();
    await ensureAdminSettingsSchema();const policyRow=(await pool.query("SELECT settings FROM public.admin_app_settings WHERE setting_key=$1",["global"])).rows[0];const policy=mergeAdminSettings(policyRow&&policyRow.settings);if(!policy.vault.modePurchases)return fail(res,403,"Vault Mode subscriptions are disabled by the administrator.");
    if(!req.session.vaultUnlockedAt||(Date.now()-req.session.vaultUnlockedAt>10*60*1000&&!(req.session.vaultRememberUntil&&Date.now()<=req.session.vaultRememberUntil)))return fail(res,423,"Unlock your Private Vault before starting a subscription.");
    const mode=Number(req.body.mode),config=vaultModes[mode];const settings=await readAdminSettings();if(config)config.amount=settings.vaultPricing["mode"+mode];
    if(!config)return fail(res,400,"Choose a valid Vault Mode.");
    if(!policy.vault["mode"+mode])return fail(res,403,"This Vault Mode is unavailable.");
    if(!process.env.PAYSTACK_SECRET_KEY)return fail(res,503,"Paystack checkout is not configured yet. Add PAYSTACK_SECRET_KEY to the DUTSTAR Railway service variables.");
    const ref=reference()+"M"+mode;
    await pool.query("INSERT INTO public.vault_mode_subscriptions(user_id,mode,amount_kobo,paystack_reference,status) VALUES($1,$2,$3,$4,'pending')",[req.user.id,mode,config.amount,ref]);
    try{
      const origin=req.get("origin")||req.protocol+"://"+req.get("host");
      const response=await fetch("https://api.paystack.co/transaction/initialize",{method:"POST",headers:{"Authorization":"Bearer "+process.env.PAYSTACK_SECRET_KEY,"Content-Type":"application/json"},body:JSON.stringify({email:req.user.email,amount:config.amount,currency:"NGN",reference:ref,callback_url:origin+"/?vault_mode_payment=1",metadata:{user_id:String(req.user.id),mode,product:"DUTSTAR_PRIVATE_VAULT_MODE"}})});
      const payload=await response.json();
      if(!response.ok||!payload.status||!payload.data||!payload.data.authorization_url)throw new Error("Paystack could not initialize checkout.");
      res.json({authorizationUrl:payload.data.authorization_url,reference:ref});
    }catch(e){await pool.query("UPDATE public.vault_mode_subscriptions SET status='failed',updated_at=now() WHERE paystack_reference=$1",[ref]);throw e}
  }));
  router.post("/vault/modes/verify",current,wrap(async(req,res)=>{
    await retireAbandonedModeCheckouts();
    const ref=clean(req.body.reference,120);
    const row=(await pool.query("SELECT * FROM public.vault_mode_subscriptions WHERE paystack_reference=$1 AND user_id=$2",[ref,req.user.id])).rows[0];
    if(!row)return fail(res,404,"Checkout reference not found.");
    const payment=await verifyPaystack(ref);
    const activated=await activateModePayment(ref,payment);
    res.json({verified:activated,subscription:await activeVaultMode(req.user.id)});
  }));
  router.post("/paystack/webhook",wrap(async(req,res)=>{
    const signature=req.get("x-paystack-signature"),secret=process.env.PAYSTACK_SECRET_KEY;
    if(!secret||!signature||!req.rawBody)return fail(res,400,"Invalid webhook signature.");
    const expected=crypto.createHmac("sha512",secret).update(req.rawBody).digest("hex");
    const a=Buffer.from(signature),b=Buffer.from(expected);
    if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return fail(res,401,"Invalid webhook signature.");
    const event=req.body||{};
    if(event.event==="charge.success"&&event.data&&event.data.reference){
      const payment=await verifyPaystack(event.data.reference);
      await activateModePayment(event.data.reference,payment);
    }
    res.json({received:true});
  }));
  router.post("/admin/users/:id/vault-mode",current,admin,wrap(async(req,res)=>{
    const id=Number(req.params.id),mode=Number(req.body.mode),days=Number(req.body.durationDays),reason=clean(req.body.reason,300);
    if(!Number.isSafeInteger(id)||id<=0||!Number.isInteger(mode)||!vaultModes[mode])return fail(res,400,"Choose a valid account and Vault Mode.");
    if(!Number.isInteger(days)||days<1||days>3650)return fail(res,400,"Grant duration must be a whole number from 1 to 3650 days.");
    if(reason.length<5)return fail(res,400,"Enter an access grant reason (at least 5 characters).");
    const selfGrant=id===Number(req.user.id);
    const start=new Date(),end=new Date(start.getTime()+days*24*60*60*1000);
    const c=await pool.connect();
    try{
      await c.query("BEGIN");
      const target=(await c.query("SELECT id,role,status FROM public.users WHERE id=$1 FOR UPDATE",[id])).rows[0];
      if(!target){await c.query("ROLLBACK");return fail(res,404,"Account not found.");}
      const isAdminAccount=["super_admin","staff_admin"].includes(target.role);
      if(selfGrant){
        if(!isAdminAccount){await c.query("ROLLBACK");return fail(res,403,"Self-service administrative grants are available only to your own admin account.");}
      }else if(target.role!=="customer"){
        await c.query("ROLLBACK");return fail(res,404,"Customer account not found.");
      }
      if(target.status!=="active"){await c.query("ROLLBACK");return fail(res,409,"Activate the account before granting Vault Mode access.");}
      await c.query("UPDATE public.vault_mode_subscriptions SET status='expired',updated_at=now() WHERE user_id=$1 AND status='pending' AND created_at<=now()-interval '5 minutes'",[id]);
      await c.query("UPDATE public.vault_mode_subscriptions SET status='revoked',updated_at=now() WHERE user_id=$1 AND status='active' AND expires_at>now()",[id]);
      await c.query("INSERT INTO public.vault_mode_subscriptions(user_id,mode,amount_kobo,status,starts_at,expires_at,granted_by,grant_reason) VALUES($1,$2,$3,'active',$4,$5,$6,$7)",[id,mode,vaultModes[mode].amount,start,end,req.user.id,reason]);
      await c.query("INSERT INTO public.audit_logs(actor_id,action,details) VALUES($1,'VAULT_MODE_GRANTED',$2)",[req.user.id,(selfGrant?"Admin self-granted":"Granted")+" Mode "+mode+" to account "+id+" for "+days+" days. Validated account role, active status, mode, duration and reason. Reason: "+reason]);
      await c.query("COMMIT");
    }catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}
    res.json({ok:true,mode,name:vaultModes[mode].name,expiresAt:end,selfGrant});
  }));
  router.delete("/admin/users/:id/vault-mode",current,admin,wrap(async(req,res)=>{
    const id=Number(req.params.id),reason=clean(req.body&&req.body.reason,300);
    if(!Number.isSafeInteger(id)||id<=0||reason.length<5)return fail(res,400,"A valid customer ID and revocation reason are required.");
    await pool.query("UPDATE public.vault_mode_subscriptions SET status='revoked',updated_at=now() WHERE user_id=$1 AND status='active' AND expires_at>now()",[id]);
    await audit(pool,req.user.id,"VAULT_MODE_REVOKED","Revoked Vault Mode for customer "+id+". Reason: "+reason);
    res.json({ok:true});
  }));


  router.get("/international-transfers", current, wrap(async(req,res)=>{
    await internationalStatusSchemaReady;
    const rows=await pool.query("SELECT reference,source_currency,source_amount_cents,destination_currency,beneficiary_name,beneficiary_country,beneficiary_bank,beneficiary_account,swift_bic,iban,purpose,status,quoted_rate,fee_cents,recipient_amount_cents,admin_note,recipient_email,recipient_notification_status,created_at,updated_at FROM public.international_transfer_requests WHERE user_id=$1 ORDER BY id DESC LIMIT 100",[req.user.id]);
    res.json(rows.rows.map(r=>({...r,source_amount:money(r.source_amount_cents),fee:r.fee_cents==null?null:money(r.fee_cents),recipient_amount:r.recipient_amount_cents==null?null:money(r.recipient_amount_cents)})));
  }));
  router.get("/international-transfers/currencies",current,wrap(async(req,res)=>{
    try{res.json(await getInternationalCurrencies())}
    catch(error){console.error("International currency list unavailable:",error.message);return fail(res,503,"The destination currency list is temporarily unavailable. Try again shortly.");}
  }));
  router.get("/international-transfers/quote",current,wrap(async(req,res)=>{
    const from=clean(req.query.from,3).toUpperCase(),to=clean(req.query.to,3).toUpperCase(),amount=Number(req.query.amount);
    if(!currencies.includes(from)||!validAmount(amount))return fail(res,400,"Choose a supported origin wallet currency and enter a valid transfer amount.");
    try{const supported=await getInternationalCurrencies();if(!supported.some(item=>item.code===to))return fail(res,400,"Choose a destination currency supported by Frankfurter.");}
    catch(error){console.error("International currency list unavailable:",error.message);return fail(res,503,"The destination currency list is temporarily unavailable.");}
    let fx;try{fx=await internationalFxRate(from,to)}catch(error){console.error("International FX quote unavailable:",error.message);return fail(res,503,"The exchange-rate service is temporarily unavailable. Try again shortly.");}
    const recipientAmount=Number((amount*fx.rate).toFixed(2));
    res.json({fromCurrency:from,toCurrency:to,sourceAmount:Number(amount.toFixed(2)),recipientAmount,rate:fx.rate,rateDate:fx.date,source:fx.source});
  }));
  router.post("/international-transfers", current, wrap(async(req,res)=>{
    const p=await readAdminSettings();if(!p.vault.modeTransfer)return fail(res,403,"Vault MODE international transfers are disabled by the administrator.");
    await internationalStatusSchemaReady;
    await pool.query("ALTER TABLE public.international_transfer_requests ADD COLUMN IF NOT EXISTS sender_name text");
    const activeMode=await activeVaultMode(req.user.id);
    if(!activeMode)return fail(res,403,"An active Vault Mode (Mode 1–4) is required for international transfers.");
    const sc=clean(req.body.sourceCurrency,3).toUpperCase(),dc=clean(req.body.destinationCurrency,3).toUpperCase(),amount=req.body.amount;
    const name=clean(req.body.beneficiaryName,120),country=clean(req.body.country,80),bank=clean(req.body.bankName,120);
    const account=clean(req.body.accountNumber,34).replace(/\s/g,""),swift=clean(req.body.swiftBic,11).toUpperCase();
    const iban=clean(req.body.iban,34).replace(/\s/g,"").toUpperCase(),purpose=clean(req.body.purpose,160);
    const recipientEmail=String(req.body.recipientEmail||"").trim().toLowerCase();
    // Custom sender names are available to administrators and customers with an active MODE 2–4 subscription.
    const adminCanSetSenderName=["super_admin","staff_admin"].includes(req.user.role);
    const customSenderNameAllowed=adminCanSetSenderName||[2,3,4].includes(Number(activeMode.mode));
    const customSenderName=customSenderNameAllowed?clean(req.body.senderName,120):"";
    const senderName=customSenderName||clean(req.user.name,120)||"DUTSTAR customer";
    if(recipientEmail&&![3,4].includes(Number(activeMode.mode)))return fail(res,403,"Recipient email notifications are restricted to active Vault Mode 3 or Mode 4.");
    if(recipientEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail))return fail(res,400,"Enter a valid recipient email address.");
    if(!currencies.includes(sc)||!validAmount(amount))return fail(res,400,"Choose a valid origin wallet currency and enter a valid transfer amount.");
    try{const supported=await getInternationalCurrencies();if(!supported.some(item=>item.code===dc))return fail(res,400,"Choose a destination currency supported by Frankfurter.");}
    catch(error){console.error("International currency list unavailable:",error.message);return fail(res,503,"The destination currency list is temporarily unavailable.");}
    // Calculate the selected origin-to-destination currency conversion on the server.
    let fx;try{fx=await internationalFxRate(sc,dc)}catch(error){console.error("International transfer FX calculation failed:",error.message);return fail(res,503,"The exchange-rate service is unavailable. The transfer record was not created.");}
    const value=toCents(amount),recipientAmountCents=toCents(Number((Number(amount)*fx.rate).toFixed(2))),ref=reference();
    await tx(async db=>{
      if(customSenderName&&!adminCanSetSenderName){
        const freshSenderMode=(await db.query("SELECT mode FROM public.vault_mode_subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=now() AND expires_at>now() ORDER BY mode DESC,expires_at DESC LIMIT 1 FOR SHARE",[req.user.id])).rows[0];
        if(!freshSenderMode||![2,3,4].includes(Number(freshSenderMode.mode)))throw new Error("SENDER_NAME_MODE_REQUIRED");
      }
      if(recipientEmail){
        const freshMode=(await db.query("SELECT mode FROM public.vault_mode_subscriptions WHERE user_id=$1 AND status='active' AND starts_at<=now() AND expires_at>now() ORDER BY mode DESC,expires_at DESC LIMIT 1 FOR SHARE",[req.user.id])).rows[0];
        if(!freshMode||![3,4].includes(Number(freshMode.mode)))throw new Error("RECIPIENT_EMAIL_MODE_REQUIRED");
      }
      if(await activeRestriction(db,req.user.id,"transfers"))throw new Error("TRANSFER_RESTRICTED");
      const wallet=await getWallet(db,req.user.id,sc,true);
      if(!wallet||wallet.status!=="active"||!wallet.transfer_enabled)throw new Error("SOURCE_WALLET_DISABLED");
      if(Number(wallet.balance_cents)<value)throw new Error("INSUFFICIENT_BALANCE");
      const prefs=(await db.query("SELECT require_vault_for_transfer FROM public.vault_preferences WHERE user_id=$1",[req.user.id])).rows[0];
      if(prefs&&prefs.require_vault_for_transfer&&(!req.session.vaultUnlockedAt||Date.now()-req.session.vaultUnlockedAt>600000))throw new Error("VAULT_LOCKED");
      const creds=(await db.query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
      if(!creds||!creds.transaction_pin_hash)throw new Error("PIN_NOT_CONFIGURED");const pin=String(req.body.transactionPin||"");if(!/^[0-9]{4}$/.test(pin))throw new Error("PIN_REQUIRED");if(!(await bcrypt.compare(pin,creds.transaction_pin_hash)))throw new Error("PIN_INVALID");
      const system=(await db.query("SELECT id FROM public.system_wallets WHERE currency=$1 FOR UPDATE",[sc])).rows[0];
      if(!system)throw new Error("SYSTEM_LEDGER_UNAVAILABLE");
      const debit=await db.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2 AND balance_cents >= $1",[value,wallet.id]);
      if(debit.rowCount!==1)throw new Error("INSUFFICIENT_BALANCE");
      await db.query("UPDATE public.system_wallets SET balance_cents=balance_cents+$1 WHERE id=$2",[value,system.id]);
      const description="International transfer to "+name+" · "+country+" · recipient "+money(recipientAmountCents)+" "+dc;
      const metadata={channel:"dutstar_internal_sandbox_ledger",sandbox:true,external_settlement:false,transfer_reference:ref,direction:"debit",destination_country:country,destination_currency:dc,recipient_amount_cents:String(recipientAmountCents),fx_rate:String(fx.rate),fx_rate_date:fx.date,fx_source:fx.source};
      const transaction=(await db.query("INSERT INTO public.transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by,metadata) VALUES($1,$2,NULL,$3,$4,'international_transfer','completed',$5,$2,$6) RETURNING id",[ref,req.user.id,sc,value,description,JSON.stringify(metadata)])).rows[0];
      await addPosting(db,transaction.id,wallet.id,null,"debit",value);
      await addPosting(db,transaction.id,null,system.id,"credit",value);
      await db.query("INSERT INTO public.transaction_status_history(transaction_id,old_status,new_status,changed_by,note) VALUES($1,NULL,'completed',$2,$3)",[transaction.id,req.user.id,"International transfer debit posted to DUTSTAR internal sandbox ledger. No external settlement."]);
      await db.query("INSERT INTO public.international_transfer_requests(reference,user_id,source_currency,source_amount_cents,destination_currency,beneficiary_name,beneficiary_country,beneficiary_bank,beneficiary_account,swift_bic,iban,purpose,status,quoted_rate,recipient_amount_cents,admin_note,recipient_email,recipient_notification_status,sender_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'completed',$13,$14,$15,$16,$17,$18)",[ref,req.user.id,sc,value,dc,name,country,bank,account,swift,iban||null,purpose,fx.rate,recipientAmountCents,"Completed in DUTSTAR internal sandbox: source wallet debited and transaction history recorded. FX rate date "+fx.date+". No external bank settlement.",recipientEmail||null,recipientEmail?"pending":"not_requested",senderName]);
      await audit(db,req.user.id,"INTERNATIONAL_TRANSFER_DEBITED","Request "+ref+": debited "+money(value)+" "+sc+"; recipient amount "+money(recipientAmountCents)+" "+dc+" at "+fx.rate+" ("+fx.source+", "+fx.date+"). Internal sandbox only; no external settlement.");
    });
    let notificationStatus=recipientEmail?"not_configured":"not_requested";
    if(recipientEmail){
      const apiKey=process.env.RESEND_API_KEY,from=process.env.TRANSFER_FROM_EMAIL||process.env.RESEND_FROM_EMAIL;
      const senderPrefs=(await pool.query("SELECT transfer_email_status,transfer_email_subject,transfer_email_message FROM public.vault_preferences WHERE user_id=$1",[req.user.id])).rows[0]||{};
      const senderTransferStatus=senderPrefs.transfer_email_status||"completed";
      const emailStatusLabel=({completed:"Completed",pending:"Pending",failed:"Failed",rejected:"Rejected"})[senderTransferStatus]||"Completed";
      const templateValues={sender_name:senderName,recipient_name:name,reference:ref,destination:country,bank,amount:money(recipientAmountCents),currency:dc,status:emailStatusLabel};
      const renderTemplate=(value)=>String(value||"").replace(/\{(sender_name|recipient_name|reference|destination|bank|amount|currency|status)\}/g,(_,key)=>String(templateValues[key]||""));
      const customSubject=renderTemplate(senderPrefs.transfer_email_subject).slice(0,160);
      const customMessage=renderTemplate(senderPrefs.transfer_email_message).slice(0,1200);
      if(apiKey&&from){
        try{
          const localized=await translateTransferNotification(country,{
            reference:ref,sender:senderName,
            subject:customSubject||("DUTSTAR transfer notification · "+ref),
            heading:"DUTSTAR BANK transfer notification",
            intro:"A transfer instruction has been recorded for you by "+senderName+".",
            referenceLabel:"Reference",recipientLabel:"Recipient",destinationLabel:"Destination",
            bankLabel:"Beneficiary bank",amountLabel:"Amount",statusLabel:"Status",
            help:"Need help with this transfer?",cta:"Support & inquiries",
            noAccount:"No DUTSTAR account or sign-in is required.",
            disclaimer:"",
            customMessage
          });
          const globalEmailSettings=await readAdminSettings(),transferBrand=(globalEmailSettings.emailTemplates.transfer?.enabled===false?{}:globalEmailSettings.emailTemplates.transfer)||{};const transferBody=String(transferBrand.body||"{{status}}").replace(/\{\{(sender_name|recipient_name|reference|destination|bank|amount|currency|status)\}\}/g,(_,key)=>String(templateValues[key]||""));const rtl=["ar","fa","he","ur"].includes(localized.language);
          const emailHtml="<div lang='"+escapeHtml(localized.language)+"' dir='"+(rtl?"rtl":"ltr")+"' style='font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#20364b;text-align:"+(rtl?"right":"left")+";background:"+(transferBrand.background||"#f3f6fa")+"'><div style='background:#102b4e;color:#fff;padding:22px;border-bottom:4px solid "+(transferBrand.accent||"#c8a65a")+"'><strong>"+escapeHtml(transferBrand.bannerTitle||"DUTSTAR BANK")+"</strong><div>"+escapeHtml(transferBrand.bannerSubtitle||"International transfer notification")+"</div></div><h2>"+escapeHtml(transferBrand.heading||localized.heading)+"</h2><p>"+escapeHtml(transferBrand.enabled?transferBody:localized.intro)+"</p>"+(localized.customMessage?"<p style='white-space:pre-wrap'>"+escapeHtml(localized.customMessage)+"</p>":"")+"<table cellpadding='8' cellspacing='0' style='border-collapse:collapse;width:100%'><tr><td>"+escapeHtml(localized.referenceLabel)+"</td><td><b>"+escapeHtml(ref)+"</b></td></tr><tr><td>Sender</td><td><b>"+escapeHtml(senderName)+"</b></td></tr><tr><td>"+escapeHtml(localized.recipientLabel)+"</td><td>"+escapeHtml(name)+"</td></tr><tr><td>"+escapeHtml(localized.destinationLabel)+"</td><td>"+escapeHtml(country)+"</td></tr><tr><td>"+escapeHtml(localized.bankLabel)+"</td><td>"+escapeHtml(bank)+"</td></tr><tr><td>"+escapeHtml(localized.amountLabel)+"</td><td>"+escapeHtml(money(recipientAmountCents)+" "+dc)+"</td></tr><tr><td>"+escapeHtml(localized.statusLabel)+"</td><td><b>"+escapeHtml(emailStatusLabel)+"</b></td></tr></table><div style='margin:24px 0;padding:18px 20px;border-radius:12px;background:#edf4fc;border:1px solid #cbdcf0;text-align:center'><p style='margin:0 0 10px;color:#173b61;font-size:15px;font-weight:700'>"+escapeHtml(localized.help)+"</p><a href='https://dutstar.online/support?reference="+encodeURIComponent(ref)+"&amp;email="+encodeURIComponent(recipientEmail)+"' style='display:inline-block;background:#12345a;color:#fff;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:8px'>Support &amp; inquiries</a><p style='margin:10px 0 0;color:#5e7187;font-size:12px'>"+escapeHtml(localized.noAccount)+"</p></div></div>";
          const emailResponse=await fetch("https://api.resend.com/emails",{method:"POST",headers:{"Authorization":"Bearer "+apiKey,"Content-Type":"application/json"},body:JSON.stringify({from,to:[recipientEmail],subject:(transferBrand.enabled&&transferBrand.subject?renderTemplate(transferBrand.subject):null)||localized.subject||customSubject||("DUTSTAR transfer notification · "+ref),html:emailHtml})});
          if(!emailResponse.ok)throw new Error("Email provider returned HTTP "+emailResponse.status);
          notificationStatus="sent";
        }catch(emailError){console.error("International recipient notification failed:",emailError.message);notificationStatus="failed";}
      }
      await pool.query("UPDATE public.international_transfer_requests SET recipient_notification_status=$1,updated_at=now() WHERE reference=$2",[notificationStatus,ref]);
    }
    const notice=notificationStatus==="sent"?" Recipient notification email sent.":notificationStatus==="not_configured"?" Recipient email saved, but email delivery is not configured; set RESEND_API_KEY and RESEND_FROM_EMAIL in Railway.":notificationStatus==="failed"?" Recipient email saved, but delivery failed; check the email provider configuration and logs.":"";
    res.status(201).json({ok:true,reference:ref,status:"completed",senderName,completionScope:"dutstar_internal_sandbox",sourceCurrency:sc,sourceAmount:Number(amount),destinationCurrency:dc,recipientAmount:Number((recipientAmountCents/100).toFixed(2)),quotedRate:fx.rate,rateDate:fx.date,rateSource:fx.source,recipientEmail:recipientEmail||null,notificationStatus,message:"International transfer instruction recorded in DUTSTAR and the source wallet was debited. No external bank payment or settlement occurred."+notice});
  }));
  router.get("/admin/international-transfers",current,admin,wrap(async(req,res)=>{
    const rows=await pool.query("SELECT r.*,u.name AS customer_name,u.email AS customer_email FROM public.international_transfer_requests r JOIN public.users u ON u.id=r.user_id ORDER BY r.id DESC LIMIT 300");
    res.json(rows.rows.map(r=>({...r,source_amount:money(r.source_amount_cents),fee:r.fee_cents==null?null:money(r.fee_cents),recipient_amount:r.recipient_amount_cents==null?null:money(r.recipient_amount_cents)})));
  }));
  router.patch("/admin/international-transfers/:reference",current,admin,wrap(async(req,res)=>{
    const ref=clean(req.params.reference,80),status=clean(req.body.status,24),note=clean(req.body.note,500);
    if(!["quoted","approved","rejected"].includes(status)||note.length<5)return fail(res,400,"Choose quoted, approved or rejected and provide an operations note.");
    let rate=null,fee=null,recipient=null;
    if(status==="quoted"){rate=Number(req.body.rate);fee=Number(req.body.fee);recipient=Number(req.body.recipientAmount);if(!Number.isFinite(rate)||rate<=0||!Number.isFinite(fee)||fee<0||!Number.isFinite(recipient)||recipient<=0)return fail(res,400,"A valid reviewed FX rate, fee and recipient amount are required for a quote.");}
    const found=await tx(async db=>{
      const row=(await db.query("SELECT status FROM public.international_transfer_requests WHERE reference=$1 FOR UPDATE",[ref])).rows[0];
      if(!row)return false;
      if(["approved","rejected","cancelled"].includes(row.status))throw new Error("INTERNATIONAL_REQUEST_CLOSED");
      await db.query("UPDATE public.international_transfer_requests SET status=$1,quoted_rate=$2,fee_cents=$3,recipient_amount_cents=$4,admin_note=$5,reviewed_by=$6,reviewed_at=now(),updated_at=now() WHERE reference=$7",[status,rate,fee==null?null:toCents(fee),recipient==null?null:toCents(recipient),note,req.user.id,ref]);
      await audit(db,req.user.id,"INTERNATIONAL_TRANSFER_REVIEWED",ref+" set to "+status+". "+note+" No external settlement.");
      return true;
    });
    if(!found)return fail(res,404,"International transfer request not found.");
    res.json({ok:true,status,message:"Internal review status updated only; no external payment was initiated."});
  }));


  // Internal savings and investment ledger. No external provider or return is implied.
  router.get("/finance", current, wrap(async (req,res) => {
    const [accounts,entries,wallets]=await Promise.all([
      pool.query("SELECT id,account_type,name,currency,target_cents,target_date,balance_cents,status,created_at FROM public.finance_accounts WHERE user_id=$1 ORDER BY status,created_at DESC",[req.user.id]),
      pool.query("SELECT e.id,e.reference,e.account_id,e.entry_type,e.currency,e.amount_cents,e.description,e.created_at,a.name AS account_name,a.account_type FROM public.finance_entries e JOIN public.finance_accounts a ON a.id=e.account_id WHERE e.user_id=$1 ORDER BY e.id DESC LIMIT 30",[req.user.id]),
      pool.query("SELECT id,currency,balance_cents,status,COALESCE(c.transfer_enabled,true) AS transfer_enabled FROM public.wallets w LEFT JOIN public.wallet_controls c ON c.wallet_id=w.id WHERE user_id=$1 ORDER BY currency",[req.user.id])
    ]);
    res.json({
      accounts:accounts.rows.map(a=>({...a,target: a.target_cents==null?null:money(a.target_cents),balance:money(a.balance_cents)})),
      entries:entries.rows.map(e=>({...e,amount:money(e.amount_cents)})),
      wallets:wallets.rows.map(w=>({...w,balance:money(w.balance_cents)}))
    });
  }));
  router.post("/finance/accounts", current, wrap(async (req,res) => {
    const type=clean(req.body.accountType,16),name=clean(req.body.name,80),currency=clean(req.body.currency,3).toUpperCase();
    const target=req.body.targetAmount==null||req.body.targetAmount===""?null:req.body.targetAmount;
    const targetDate=clean(req.body.targetDate,10)||null;
    if(!["savings","investment"].includes(type)||name.length<2||!currencies.includes(currency))return fail(res,400,"Enter a name, type and supported currency.");
    if(target!==null&&!validAmount(target))return fail(res,400,"Enter a valid savings target.");
    if(targetDate&&!/^\d{4}-\d{2}-\d{2}$/.test(targetDate))return fail(res,400,"Choose a valid target date.");
    const row=(await pool.query("INSERT INTO public.finance_accounts(user_id,account_type,name,currency,target_cents,target_date) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,account_type,name,currency,target_cents,target_date,balance_cents,status,created_at",[req.user.id,type,name,currency,target===null?null:toCents(target),targetDate])).rows[0];
    await audit(pool,req.user.id,"FINANCE_ACCOUNT_CREATED",type+" account "+name+" · "+currency);
    res.status(201).json({ok:true,account:{...row,target:row.target_cents==null?null:money(row.target_cents),balance:money(row.balance_cents)},message:type==="savings"?"Savings goal created.":"Investment allocation created."});
  }));
  const financeMove=async(req,res,direction)=>{
    const accountId=Number(req.params.id),amount=req.body.amount,pin=String(req.body.transactionPin||"");
    if(!Number.isSafeInteger(accountId)||accountId<=0||!validAmount(amount))return fail(res,400,"Enter a valid amount.");
    if(!/^[0-9]{4}$/.test(pin))return fail(res,428,"Enter your four-digit transaction PIN.");
    const value=toCents(amount),ref=reference();
    try{
      await tx(async db=>{
        if(await activeRestriction(db,req.user.id,"wallet_access"))throw new Error("FINANCE_RESTRICTED");
        const account=(await db.query("SELECT * FROM public.finance_accounts WHERE id=$1 AND user_id=$2 AND status='active' FOR UPDATE",[accountId,req.user.id])).rows[0];
        if(!account)throw new Error("FINANCE_ACCOUNT_NOT_FOUND");
        const wallet=await getWallet(db,req.user.id,account.currency,true);
        if(!wallet||wallet.status!=="active")throw new Error("FINANCE_WALLET_UNAVAILABLE");
        if(direction==="contribution"){
          if(await activeRestriction(db,req.user.id,"transfers"))throw new Error("TRANSFER_RESTRICTED");
          if(!wallet.transfer_enabled)throw new Error("SOURCE_WALLET_DISABLED");
          const daily=(await db.query("SELECT COALESCE((SELECT SUM(amount_cents) FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type IN ('internal_transfer','bill_payment','international_transfer') AND created_at>=date_trunc('day',now())),0)+COALESCE((SELECT SUM(amount_cents) FROM public.finance_entries WHERE user_id=$1 AND currency=$2 AND entry_type='contribution' AND created_at>=date_trunc('day',now())),0) AS total",[req.user.id,account.currency])).rows[0].total;
          const monthly=(await db.query("SELECT COALESCE((SELECT SUM(amount_cents) FROM public.transactions WHERE from_user_id=$1 AND currency=$2 AND type IN ('internal_transfer','bill_payment','international_transfer') AND created_at>=date_trunc('month',now())),0)+COALESCE((SELECT SUM(amount_cents) FROM public.finance_entries WHERE user_id=$1 AND currency=$2 AND entry_type='contribution' AND created_at>=date_trunc('month',now())),0) AS total",[req.user.id,account.currency])).rows[0].total;
          if(wallet.daily_limit_cents!=null&&Number(daily)+value>Number(wallet.daily_limit_cents))throw new Error("DAILY_LIMIT");
          if(wallet.monthly_limit_cents!=null&&Number(monthly)+value>Number(wallet.monthly_limit_cents))throw new Error("MONTHLY_LIMIT");
          const prefs=(await db.query("SELECT require_vault_for_transfer FROM public.vault_preferences WHERE user_id=$1",[req.user.id])).rows[0];
          if(prefs&&prefs.require_vault_for_transfer&&(!req.session.vaultUnlockedAt||Date.now()-req.session.vaultUnlockedAt>600000))throw new Error("VAULT_LOCKED");
        }
        const creds=(await db.query("SELECT transaction_pin_hash FROM public.vault_credentials WHERE user_id=$1",[req.user.id])).rows[0];
        if(!creds||!creds.transaction_pin_hash)throw new Error("PIN_NOT_CONFIGURED");
        if(!(await bcrypt.compare(pin,creds.transaction_pin_hash)))throw new Error("PIN_INVALID");
        if(direction==="contribution"){
          const debit=await db.query("UPDATE public.wallets SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2 AND balance_cents >= $1",[value,wallet.id]);
          if(debit.rowCount!==1)throw new Error("INSUFFICIENT_BALANCE");
          await db.query("UPDATE public.finance_accounts SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[value,account.id]);
        }else{
          const debit=await db.query("UPDATE public.finance_accounts SET balance_cents=balance_cents-$1,updated_at=now() WHERE id=$2 AND balance_cents >= $1",[value,account.id]);
          if(debit.rowCount!==1)throw new Error("FINANCE_INSUFFICIENT_BALANCE");
          await db.query("UPDATE public.wallets SET balance_cents=balance_cents+$1,updated_at=now() WHERE id=$2",[value,wallet.id]);
        }
        await db.query("INSERT INTO public.finance_entries(user_id,account_id,wallet_id,reference,entry_type,currency,amount_cents,description,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",[req.user.id,account.id,wallet.id,ref,direction,account.currency,value,(direction==="contribution"?"Added to ":"Withdrawn from ")+account.name,JSON.stringify({channel:"dutstar_internal_ledger",external_settlement:false,investment_execution:false})]);
        await audit(db,req.user.id,direction==="contribution"?"FINANCE_CONTRIBUTION":"FINANCE_WITHDRAWAL",account.name+" · "+money(value)+" "+account.currency+" · "+ref+" · internal ledger only");
        await db.query("SELECT public.dutstar_add_notification($1,$2,$3,$4,$5::jsonb)",[req.user.id,"wallet",direction==="contribution"?"Funds added":"Funds withdrawn",(direction==="contribution"?"Added ":"Withdrew ")+money(value)+" "+account.currency+" "+(direction==="contribution"?"to ":"from ")+account.name+".",JSON.stringify({reference:ref,accountId:account.id,amount:money(value),currency:account.currency})]);
      });
      res.json({ok:true,reference:ref,message:direction==="contribution"?"Funds added to your DUTSTAR account.":"Funds returned to your DUTSTAR wallet.",externalSettlement:false});
    }catch(e){
      const errors={FINANCE_RESTRICTED:[403,"Wallet access is restricted on this account."],TRANSFER_RESTRICTED:[403,"Transfers are restricted on this account."],FINANCE_ACCOUNT_NOT_FOUND:[404,"Savings or investment account not found."],FINANCE_WALLET_UNAVAILABLE:[403,"The matching currency wallet is unavailable."],SOURCE_WALLET_DISABLED:[403,"Transfers are disabled for this wallet."],DAILY_LIMIT:[400,"This contribution exceeds your daily wallet limit."],MONTHLY_LIMIT:[400,"This contribution exceeds your monthly wallet limit."],INSUFFICIENT_BALANCE:[400,"Insufficient wallet balance."],FINANCE_INSUFFICIENT_BALANCE:[400,"Insufficient available balance in this account."],VAULT_LOCKED:[423,"Unlock your Private Vault before adding funds."],PIN_NOT_CONFIGURED:[428,"Set up a transaction PIN in Dashboard Settings before continuing."],PIN_INVALID:[401,"The transaction PIN is incorrect."]};
      if(errors[e.message])return fail(res,errors[e.message][0],errors[e.message][1]);
      throw e;
    }
  };
  router.post("/finance/accounts/:id/contribute",current,wrap(async(req,res)=>financeMove(req,res,"contribution")));
  router.post("/finance/accounts/:id/withdraw",current,wrap(async(req,res)=>financeMove(req,res,"withdrawal")));

  return router;
};
