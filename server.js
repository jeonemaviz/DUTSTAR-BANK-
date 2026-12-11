const express = require("express");
const session = require("express-session");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const { createClient } = require("@supabase/supabase-js");
const WebSocket = require("ws");
const SQLiteStore = require("connect-sqlite3")(session);
const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DB_FILE = process.env.DB_FILE || "./data/dutstar.sqlite";
fs.mkdirSync(path.dirname(path.resolve(DB_FILE)), {recursive:true});
const db = new Database(DB_FILE);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
const userColumns = db.prepare("PRAGMA table_info(users)").all().map(c=>c.name);
if (!userColumns.includes("auth_user_id")) db.exec("ALTER TABLE users ADD COLUMN auth_user_id TEXT");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_auth_user_id_unique ON users(auth_user_id) WHERE auth_user_id IS NOT NULL");
const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || "";
const supabase = SUPABASE_URL && SUPABASE_KEY ? createClient(SUPABASE_URL, SUPABASE_KEY, {auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},realtime:{transport:WebSocket}}) : null;
const adminEmail = (process.env.ADMIN_EMAIL || "offixiatoolz@gmail.com").trim().toLowerCase();
const staffEmails = new Set((process.env.STAFF_EMAIL_ALLOWLIST || "").split(",").map(v=>v.trim().toLowerCase()).filter(Boolean));
function authReady(res){ if(!supabase){res.status(503).json({error:"Authentication is not configured. Add SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in Railway variables."});return false;} return true; }

db.exec(`
CREATE TABLE IF NOT EXISTS users(
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
 password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer',
 status TEXT NOT NULL DEFAULT 'active', account_no TEXT UNIQUE NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS wallets(
 id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id),
 currency TEXT NOT NULL, balance_cents INTEGER NOT NULL DEFAULT 0,
 UNIQUE(user_id,currency)
);
CREATE TABLE IF NOT EXISTS transactions(
 id INTEGER PRIMARY KEY AUTOINCREMENT, reference TEXT NOT NULL UNIQUE,
 from_user_id INTEGER REFERENCES users(id), to_user_id INTEGER REFERENCES users(id),
 currency TEXT NOT NULL, amount_cents INTEGER NOT NULL, type TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'completed', description TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, created_by INTEGER REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS audit_logs(
 id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id INTEGER REFERENCES users(id),
 action TEXT NOT NULL, details TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

const currencies = ["USD","EUR","GBP"];
const money = cents => (cents/100).toFixed(2);
const ref = () => "DST"+Date.now().toString(36).toUpperCase()+Math.random().toString(36).slice(2,7).toUpperCase();
function audit(actor, action, details="") {
 db.prepare("INSERT INTO audit_logs(actor_id,action,details) VALUES(?,?,?)").run(actor||null,action,String(details).slice(0,500));
}
function accountNo(){ return "DS"+Math.floor(1000000000+Math.random()*8999999999); }
function createWallets(uid){ for(const c of currencies) db.prepare("INSERT OR IGNORE INTO wallets(user_id,currency,balance_cents) VALUES(?,?,0)").run(uid,c); }
function seedAdmin(){
 const email=(process.env.ADMIN_EMAIL||"admin@dutstarbank.local").toLowerCase();
 const pass=process.env.ADMIN_PASSWORD||"ChangeThisAdminPassword!2026";
 let u=db.prepare("SELECT id FROM users WHERE email=?").get(email);
 if(!u){
   const hash=bcrypt.hashSync(pass,12);
   const info=db.prepare("INSERT INTO users(name,email,password_hash,role,account_no) VALUES(?,?,?,?,?)").run("DUTSTAR Super Admin",email,hash,"super_admin",accountNo());
   createWallets(info.lastInsertRowid);
   console.log("Initial admin created:",email);
 }
}
// Admin identities are provisioned only after successful Supabase authentication.

app.disable("x-powered-by");
app.use(helmet({contentSecurityPolicy:false}));
app.use(express.json({limit:"100kb"}));
app.use(express.urlencoded({extended:false}));
app.use(session({
 secret:process.env.SESSION_SECRET,
 resave:false,saveUninitialized:false,
 proxy:true,
 cookie:{httpOnly:true,sameSite:"lax",secure:process.env.NODE_ENV==="production",maxAge:8*60*60*1000}
}));
app.use("/api",rateLimit({windowMs:15*60*1000,limit:300,standardHeaders:true,legacyHeaders:false}));

// Public health endpoint for Render and uptime monitoring.
app.get("/health",(req,res)=>res.status(200).json({status:"ok",service:"dutstar-bank"}));

const publicUser = u => ({id:u.id,name:u.name,email:u.email,role:u.role,status:u.status,accountNo:u.account_no});
function persistAuth(req, session) {
 req.session.authAccessToken=session.access_token;
 req.session.authRefreshToken=session.refresh_token;
 req.session.authExpiresAt=Date.now()+(Number(session.expires_in||3600)*1000);
}
function roleFor(email) {
 const normalized=String(email||"").toLowerCase();
 if(normalized===adminEmail) return "super_admin";
 if(staffEmails.has(normalized)) return "staff_admin";
 return "customer";
}
function ensureLocalUser(authUser) {
 const email=String(authUser.email||"").trim().toLowerCase();
 if(!email) throw new Error("Verified email address is required.");
 const role=roleFor(email);
 let user=db.prepare("SELECT * FROM users WHERE auth_user_id=? OR lower(email)=?").get(authUser.id,email);
 if(user) {
  db.prepare("UPDATE users SET auth_user_id=?,email=?,name=?,role=? WHERE id=?").run(authUser.id,email,String(authUser.user_metadata?.full_name||user.name||email.split("@")[0]).slice(0,80),role,user.id);
  user=db.prepare("SELECT * FROM users WHERE id=?").get(user.id);
 } else {
  const name=String(authUser.user_metadata?.full_name||email.split("@")[0]).slice(0,80);
  const placeholder=bcrypt.hashSync(require("crypto").randomBytes(32).toString("hex"),12);
  const info=db.prepare("INSERT INTO users(name,email,password_hash,role,account_no,auth_user_id) VALUES(?,?,?,?,?,?)").run(name,email,placeholder,role,accountNo(),authUser.id);
  createWallets(info.lastInsertRowid);
  user=db.prepare("SELECT * FROM users WHERE id=?").get(info.lastInsertRowid);
  audit(user.id,"CUSTOMER_REGISTERED","Verified Supabase identity: "+email);
 }
 if(user.status!=="active") throw new Error("This account is not active. Contact support.");
 return user;
}
async function current(req,res,next){
 try {
  if(!supabase) return res.status(503).json({error:"Authentication is not configured."});
  if(!req.session.authAccessToken || !req.session.authRefreshToken) return res.status(401).json({error:"Please sign in."});
  let result=await supabase.auth.getUser(req.session.authAccessToken);
  if(result.error && req.session.authRefreshToken) {
   const refreshed=await supabase.auth.refreshSession({refresh_token:req.session.authRefreshToken});
   if(refreshed.error || !refreshed.data.session) { req.session.destroy(()=>{}); return res.status(401).json({error:"Your session expired. Please sign in again."}); }
   persistAuth(req,refreshed.data.session);
   result=await supabase.auth.getUser(refreshed.data.session.access_token);
  }
  if(result.error || !result.data.user) {req.session.destroy(()=>{});return res.status(401).json({error:"Please sign in again."});}
  req.user=ensureLocalUser(result.data.user);
  req.supabaseUser=createClient(SUPABASE_URL,SUPABASE_KEY,{global:{headers:{Authorization:"Bearer "+req.session.authAccessToken}},auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},realtime:{transport:WebSocket}});
  next();
 } catch(e) { next(e); }
}
app.post("/api/register",async(req,res)=>{
 if(!authReady(res)) return;
 const name=String(req.body.name||"").trim(),email=String(req.body.email||"").trim().toLowerCase(),password=String(req.body.password||"");
 if(name.length<2||name.length>80||!/^.+@.+\..+$/.test(email)||password.length<8) return res.status(400).json({error:"Enter a valid name and email. Password must be at least 8 characters."});
 try {
  const {data,error}=await supabase.auth.signUp({email,password,options:{data:{full_name:name}}});
  if(error) return res.status(400).json({error:error.message});
  if(data.session) {
   const user=ensureLocalUser(data.user); persistAuth(req,data.session);
   return res.json({verified:true,user:publicUser(user)});
  }
  return res.status(202).json({verificationRequired:true,email,message:"Enter the verification code sent to your email."});
 } catch(e) {res.status(400).json({error:e.message||"Signup could not be completed."});}
});
app.post("/api/verify-otp",async(req,res)=>{
 if(!authReady(res)) return;
 const email=String(req.body.email||"").trim().toLowerCase(),token=String(req.body.token||"").trim();
 if(!email||!/^\\d{6}$/.test(token)) return res.status(400).json({error:"Enter the 6-digit email verification code."});
 try {
  const {data,error}=await supabase.auth.verifyOtp({email,token,type:"signup"});
  if(error||!data.session) return res.status(400).json({error:error?.message||"Verification failed. Request a new code."});
  const user=ensureLocalUser(data.user);persistAuth(req,data.session);
  res.json({verified:true,user:publicUser(user)});
 } catch(e) {res.status(400).json({error:e.message||"Verification failed."});}
});
app.post("/api/resend-otp",async(req,res)=>{
 if(!authReady(res)) return;
 const email=String(req.body.email||"").trim().toLowerCase();
 try {const {error}=await supabase.auth.resend({type:"signup",email});if(error)return res.status(400).json({error:error.message});res.json({ok:true,message:"A new verification code has been sent."});}
 catch(e){res.status(400).json({error:e.message||"Could not resend verification code."});}
});
app.post("/api/login",async(req,res)=>{
 if(!authReady(res)) return;
 const email=String(req.body.email||"").trim().toLowerCase(),password=String(req.body.password||"");
 try {
  const {data,error}=await supabase.auth.signInWithPassword({email,password});
  if(error||!data.session) return res.status(401).json({error:"Invalid credentials, or verify your email before signing in."});
  if(!data.user.email_confirmed_at) return res.status(403).json({error:"Verify your email address before signing in."});
  const user=ensureLocalUser(data.user);persistAuth(req,data.session);audit(user.id,"LOGIN");
  res.json({user:publicUser(user)});
 } catch(e) {res.status(401).json({error:e.message||"Sign in failed."});}
});
app.post("/api/logout",(req,res)=>{req.session.destroy(()=>res.json({ok:true}));});
app.get("/api/me",current,(req,res)=>res.json({user:publicUser(req.user)}));
function admin(req,res,next){
 if(!["super_admin","staff_admin"].includes(req.user.role)) return res.status(403).json({error:"Administrator access required."});
 next();
}
function superAdmin(req,res,next){
 if(req.user.role!=="super_admin") return res.status(403).json({error:"Super Admin access required."});
 next();
}
function getWallet(uid,c){return db.prepare("SELECT * FROM wallets WHERE user_id=? AND currency=?").get(uid,c);}
function validAmount(v){return Number.isFinite(Number(v)) && Number(v)>0 && Number(v)<=1000000000;}
function cents(v){return Math.round(Number(v)*100);}
function txInsert(data){
 return db.prepare(`INSERT INTO transactions(reference,from_user_id,to_user_id,currency,amount_cents,type,status,description,created_by)
 VALUES(@reference,@from_user_id,@to_user_id,@currency,@amount_cents,@type,@status,@description,@created_by)`).run(data);
}
app.post("/api/register",(req,res)=>{
 const name=String(req.body.name||"").trim(), email=String(req.body.email||"").trim().toLowerCase(), password=String(req.body.password||"");
 if(name.length<2||name.length>80||!/^.+@.+\..+$/.test(email)||password.length<10) return res.status(400).json({error:"Enter a valid name and email. Password must be at least 10 characters."});
 try{
  const info=db.prepare("INSERT INTO users(name,email,password_hash,role,account_no) VALUES(?,?,?,?,?)").run(name,email,bcrypt.hashSync(password,12),"customer",accountNo());
  createWallets(info.lastInsertRowid); audit(info.lastInsertRowid,"CUSTOMER_REGISTERED",email);
  req.session.uid=info.lastInsertRowid;
  res.json({user:publicUser(db.prepare("SELECT * FROM users WHERE id=?").get(info.lastInsertRowid))});
 }catch(e){res.status(409).json({error:"An account with this email may already exist."});}
});
app.post("/api/login",(req,res)=>{
 const email=String(req.body.email||"").toLowerCase().trim(), password=String(req.body.password||"");
 const u=db.prepare("SELECT * FROM users WHERE email=?").get(email);
 if(!u||!bcrypt.compareSync(password,u.password_hash)||u.status!=="active") return res.status(401).json({error:"Invalid credentials or inactive account."});
 req.session.uid=u.id; audit(u.id,"LOGIN"); res.json({user:publicUser(u)});
});
app.post("/api/logout",(req,res)=>{if(req.session.uid)audit(req.session.uid,"LOGOUT");req.session.destroy(()=>res.json({ok:true}));});
app.get("/api/me",current,(req,res)=>res.json({user:publicUser(req.user)}));
app.get("/api/dashboard",current,(req,res)=>{
 const wallets=db.prepare("SELECT currency,balance_cents FROM wallets WHERE user_id=? ORDER BY currency").all(req.user.id).map(w=>({...w,balance:money(w.balance_cents)}));
 const transactions=db.prepare(`SELECT t.*, fu.name from_name, tu.name to_name FROM transactions t
 LEFT JOIN users fu ON fu.id=t.from_user_id LEFT JOIN users tu ON tu.id=t.to_user_id
 WHERE t.from_user_id=? OR t.to_user_id=? ORDER BY t.id DESC LIMIT 12`).all(req.user.id,req.user.id);
 res.json({user:publicUser(req.user),wallets,transactions:transactions.map(t=>({...t,amount:money(t.amount_cents)}))});
});
app.post("/api/transfer",current,(req,res)=>{
 const toAccount=String(req.body.accountNo||"").trim(), currency=String(req.body.currency||"").toUpperCase(), amount=req.body.amount, description=String(req.body.description||"").trim().slice(0,120);
 if(!currencies.includes(currency)||!validAmount(amount))return res.status(400).json({error:"Choose a supported wallet and enter a valid amount."});
 const dest=db.prepare("SELECT * FROM users WHERE account_no=? AND status='active'").get(toAccount);
 if(!dest)return res.status(404).json({error:"Recipient account was not found or is inactive."});
 if(dest.id===req.user.id)return res.status(400).json({error:"You cannot transfer to your own account."});
 const value=cents(amount), source=getWallet(req.user.id,currency), target=getWallet(dest.id,currency);
 if(!source||source.balance_cents<value)return res.status(400).json({error:"Insufficient available balance."});
 const run=db.transaction(()=>{
  db.prepare("UPDATE wallets SET balance_cents=balance_cents-? WHERE id=?").run(value,source.id);
  db.prepare("UPDATE wallets SET balance_cents=balance_cents+? WHERE id=?").run(value,target.id);
  txInsert({reference:ref(),from_user_id:req.user.id,to_user_id:dest.id,currency,amount_cents:value,type:"internal_transfer",status:"completed",description:description||"Internal wallet transfer",created_by:req.user.id});
  audit(req.user.id,"INTERNAL_TRANSFER",`${currency} ${money(value)} to ${dest.account_no}`);
 });
 try{run();res.json({ok:true,message:"Internal ledger transfer completed.",reference:db.prepare("SELECT reference FROM transactions ORDER BY id DESC LIMIT 1").get().reference});}
 catch(e){res.status(500).json({error:"Transfer could not be completed."});}
});
app.get("/api/transactions",current,(req,res)=>{
 const rows=db.prepare(`SELECT t.*,fu.name from_name,tu.name to_name FROM transactions t LEFT JOIN users fu ON fu.id=t.from_user_id LEFT JOIN users tu ON tu.id=t.to_user_id
 WHERE t.from_user_id=? OR t.to_user_id=? ORDER BY t.id DESC LIMIT 200`).all(req.user.id,req.user.id);
 res.json(rows.map(t=>({...t,amount:money(t.amount_cents)})));
});
app.get("/api/vault",current,(req,res)=>{
 const wallets=db.prepare("SELECT currency,balance_cents FROM wallets WHERE user_id=?").all(req.user.id).map(w=>({...w,balance:money(w.balance_cents)}));
 res.json({wallets,accountNo:req.user.account_no,security:{passwordChangeAvailable:true,transactionPinConfigured:false,transferLimit:"Not configured"},note:"Vault settings are customer-controlled. Sensitive credentials are never shown to administrators."});
});
app.post("/api/change-password",current,async(req,res)=>{
 const next=String(req.body.newPassword||"");
 if(next.length<8)return res.status(400).json({error:"New password must be at least 8 characters."});
 const {error}=await req.supabaseUser.auth.updateUser({password:next});
 if(error)return res.status(400).json({error:error.message});
 audit(req.user.id,"PASSWORD_CHANGED");res.json({ok:true});
});

// Admin APIs
app.get("/api/admin/overview",current,admin,(req,res)=>{
 const users=db.prepare("SELECT COUNT(*) n FROM users WHERE role='customer'").get().n;
 const tx=db.prepare("SELECT COUNT(*) n FROM transactions").get().n;
 const wallets=db.prepare("SELECT currency,SUM(balance_cents) total FROM wallets GROUP BY currency").all().map(x=>({...x,total:money(x.total)}));
 const recent=db.prepare(`SELECT t.*,fu.name from_name,tu.name to_name FROM transactions t LEFT JOIN users fu ON fu.id=t.from_user_id LEFT JOIN users tu ON tu.id=t.to_user_id ORDER BY t.id DESC LIMIT 20`).all().map(t=>({...t,amount:money(t.amount_cents)}));
 res.json({users,transactions:tx,wallets,recent});
});
app.get("/api/admin/users",current,admin,(req,res)=>{
 res.json(db.prepare("SELECT id,name,email,role,status,account_no,created_at FROM users ORDER BY id DESC").all());
});
app.post("/api/admin/users/:id/status",current,admin,(req,res)=>{
 const id=Number(req.params.id), status=req.body.status;
 if(!["active","suspended","restricted"].includes(status))return res.status(400).json({error:"Invalid account status."});
 const target=db.prepare("SELECT * FROM users WHERE id=?").get(id);
 if(!target||target.role==="super_admin")return res.status(400).json({error:"This account cannot be changed."});
 db.prepare("UPDATE users SET status=? WHERE id=?").run(status,id);audit(req.user.id,"USER_STATUS_CHANGED",`${id}:${status}`);res.json({ok:true});
});
app.post("/api/admin/users/:id/role",current,superAdmin,(req,res)=>{
 const role=req.body.role;
 if(!["customer","staff_admin"].includes(role))return res.status(400).json({error:"Invalid role."});
 const target=db.prepare("SELECT * FROM users WHERE id=?").get(Number(req.params.id));
 if(!target||target.role==="super_admin")return res.status(400).json({error:"User not found or protected."});
 db.prepare("UPDATE users SET role=? WHERE id=?").run(role,target.id);audit(req.user.id,"USER_ROLE_CHANGED",`${target.id}:${role}`);res.json({ok:true});
});
app.post("/api/admin/adjustment",current,admin,(req,res)=>{
 const account=String(req.body.accountNo||""), currency=String(req.body.currency||"").toUpperCase(), amount=Number(req.body.amount), direction=req.body.direction;
 if(!currencies.includes(currency)||!validAmount(amount)||!["credit","debit"].includes(direction))return res.status(400).json({error:"Invalid adjustment details."});
 const target=db.prepare("SELECT * FROM users WHERE account_no=? AND role='customer' AND status='active'").get(account);
 if(!target)return res.status(404).json({error:"Active customer not found."});
 const w=getWallet(target.id,currency), value=cents(amount);
 if(direction==="debit"&&w.balance_cents<value)return res.status(400).json({error:"Insufficient wallet balance."});
 const run=db.transaction(()=>{
  db.prepare("UPDATE wallets SET balance_cents=balance_cents+? WHERE id=?").run(direction==="credit"?value:-value,w.id);
  txInsert({reference:ref(),from_user_id:direction==="debit"?target.id:null,to_user_id:direction==="credit"?target.id:null,currency,amount_cents:value,type:"admin_"+direction,status:"completed",description:"Administrator ledger adjustment",created_by:req.user.id});
  audit(req.user.id,"LEDGER_ADJUSTMENT",`${direction} ${currency} ${money(value)} for ${account}`);
 });
 run();res.json({ok:true,message:"Ledger adjustment posted."});
});
app.get("/api/admin/audit",current,admin,(req,res)=>{
 res.json(db.prepare(`SELECT a.*,u.name actor_name,u.email actor_email FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 250`).all());
});
app.get("/api/admin/transactions",current,admin,(req,res)=>{
 res.json(db.prepare(`SELECT t.*,fu.name from_name,tu.name to_name FROM transactions t LEFT JOIN users fu ON fu.id=t.from_user_id LEFT JOIN users tu ON tu.id=t.to_user_id ORDER BY t.id DESC LIMIT 250`).all().map(t=>({...t,amount:money(t.amount_cents)})));
});
// Serve frontend assets from the repository root; do not expose server-side files.
app.get("/style.css",(req,res)=>res.sendFile(path.join(__dirname,"Style.css")));
app.get("/app.js",(req,res)=>res.sendFile(path.join(__dirname,"app.js")));
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"index.html")));
app.listen(PORT,()=>console.log(`DUTSTAR BANK listening on ${PORT}`));
        
