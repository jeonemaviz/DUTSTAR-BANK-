"use strict";

// Destination-country language selection for recipient transfer notifications.
// Dynamic values (names, amounts, references, bank details) are translated as text only;
// the underlying transaction record and values are never modified.
const COUNTRY_LANGUAGE = {
  "Afghanistan":"fa","Albania":"sq","Algeria":"ar","Andorra":"ca","Angola":"pt","Argentina":"es","Armenia":"hy","Australia":"en","Austria":"de","Azerbaijan":"az","Bahrain":"ar","Bangladesh":"bn","Belgium":"nl","Benin":"fr","Bhutan":"dz","Bolivia (Plurinational State of)":"es","Bosnia and Herzegovina":"bs","Botswana":"en","Brazil":"pt","Bulgaria":"bg","Burkina Faso":"fr","Burundi":"fr","Cambodia":"km","Cameroon":"fr","Canada":"en","Cabo Verde":"pt","Chile":"es","China":"zh-CN","Colombia":"es","Costa Rica":"es","Côte d'Ivoire":"fr","Croatia":"hr","Cuba":"es","Cyprus":"el","Czechia":"cs","Denmark":"da","Djibouti":"fr","Dominican Republic":"es","Ecuador":"es","Egypt":"ar","El Salvador":"es","Estonia":"et","Ethiopia":"am","Finland":"fi","France":"fr","Gabon":"fr","Gambia":"en","Georgia":"ka","Germany":"de","Ghana":"en","Greece":"el","Guatemala":"es","Guinea":"fr","Guinea-Bissau":"pt","Haiti":"fr","Honduras":"es","Hong Kong":"zh-TW","Hungary":"hu","Iceland":"is","India":"hi","Indonesia":"id","Iran (Islamic Republic of)":"fa","Iraq":"ar","Ireland":"en","Israel":"he","Italy":"it","Jamaica":"en","Japan":"ja","Jordan":"ar","Kazakhstan":"kk","Kenya":"sw","Korea, Republic of":"ko","Kuwait":"ar","Kyrgyzstan":"ky","Lao People's Democratic Republic":"lo","Latvia":"lv","Lebanon":"ar","Lesotho":"en","Liberia":"en","Libya":"ar","Lithuania":"lt","Luxembourg":"fr","Madagascar":"fr","Malawi":"en","Malaysia":"ms","Maldives":"dv","Mali":"fr","Malta":"mt","Mauritania":"ar","Mauritius":"en","Mexico":"es","Moldova, Republic of":"ro","Mongolia":"mn","Montenegro":"sr","Morocco":"ar","Mozambique":"pt","Myanmar":"my","Namibia":"en","Nepal":"ne","Netherlands, Kingdom of the":"nl","New Zealand":"en","Nicaragua":"es","Niger":"fr","Nigeria":"en","North Macedonia":"mk","Norway":"no","Oman":"ar","Pakistan":"ur","Panama":"es","Papua New Guinea":"en","Paraguay":"es","Peru":"es","Philippines":"fil","Poland":"pl","Portugal":"pt","Puerto Rico":"es","Qatar":"ar","Romania":"ro","Russian Federation":"ru","Rwanda":"rw","Saudi Arabia":"ar","Senegal":"fr","Serbia":"sr","Seychelles":"en","Sierra Leone":"en","Singapore":"en","Slovakia":"sk","Slovenia":"sl","Somalia":"so","South Africa":"en","South Sudan":"en","Spain":"es","Sri Lanka":"si","Sudan":"ar","Suriname":"nl","Sweden":"sv","Switzerland":"de","Syrian Arab Republic":"ar","Taiwan, Province of China":"zh-TW","Tajikistan":"tg","Tanzania, United Republic of":"sw","Thailand":"th","Togo":"fr","Trinidad and Tobago":"en","Tunisia":"ar","Türkiye":"tr","Uganda":"en","Ukraine":"uk","United Arab Emirates":"ar","United Kingdom of Great Britain and Northern Ireland":"en","United States of America":"en","Uruguay":"es","Uzbekistan":"uz","Venezuela (Bolivarian Republic of)":"es","Viet Nam":"vi","Yemen":"ar","Zambia":"en","Zimbabwe":"en",
  "Antarctica":"en","Bonaire, Sint Eustatius and Saba":"nl","Bouvet Island":"no","British Indian Ocean Territory":"en","Central African Republic":"fr","Chad":"fr","Christmas Island":"en","Cocos (Keeling) Islands":"en","Comoros":"ar","Dominica":"en","Equatorial Guinea":"es","Eritrea":"ti","Falkland Islands (Malvinas)":"en","Faroe Islands":"fo","French Southern Territories":"fr","Gibraltar":"en","Grenada":"en","Guernsey":"en","Heard Island and McDonald Islands":"en","Holy See":"it","Kiribati":"en","Korea (Democratic People's Republic of)":"ko","Liechtenstein":"de","Macao":"zh-TW","Marshall Islands":"en","Micronesia (Federated States of)":"en","Nauru":"en","Niue":"en","Norfolk Island":"en","Northern Mariana Islands":"en","Palau":"en","Pitcairn":"en","Saint Barthélemy":"fr","Saint Helena, Ascension and Tristan da Cunha":"en","Saint Kitts and Nevis":"en","Saint Martin (French part)":"fr","Saint Pierre and Miquelon":"fr","South Georgia and the South Sandwich Islands":"en","Svalbard and Jan Mayen":"no","Tokelau":"en","Turkmenistan":"tk","Tuvalu":"en","United States Minor Outlying Islands":"en","Wallis and Futuna":"fr","Western Sahara":"ar",
  "Åland Islands":"sv","American Samoa":"en","Anguilla":"en","Antigua and Barbuda":"en","Aruba":"nl","Bahamas":"en","Barbados":"en","Belarus":"be","Belize":"en","Bermuda":"en","Brunei Darussalam":"ms","Cayman Islands":"en","Congo":"fr","Congo, Democratic Republic of the":"fr","Cook Islands":"en","Curaçao":"nl","Eswatini":"en","Fiji":"en","French Guiana":"fr","French Polynesia":"fr","Greenland":"kl","Guadeloupe":"fr","Guam":"en","Guyana":"en","Isle of Man":"en","Jersey":"en","Kosovo":"sq","Macau":"zh-TW","Martinique":"fr","Mayotte":"fr","Monaco":"fr","Montserrat":"en","New Caledonia":"fr","Palestine, State of":"ar","Réunion":"fr","Saint Lucia":"en","Saint Vincent and the Grenadines":"en","Samoa":"sm","San Marino":"it","Sao Tome and Principe":"pt","Sint Maarten (Dutch part)":"nl","Solomon Islands":"en","Taiwan":"zh-TW","Timor-Leste":"pt","Tonga":"to","Turks and Caicos Islands":"en","Vanuatu":"bi","Virgin Islands (British)":"en","Virgin Islands (U.S.)":"en","Zanzibar":"sw"
};

const PHRASES = {
  fr: {
    subject:"Notification de transfert DUTSTAR · {reference}", heading:"Notification de transfert DUTSTAR BANK",
    intro:"Une instruction de transfert a été enregistrée pour vous par {sender}.",
    reference:"Référence",recipient:"Bénéficiaire",destination:"Destination",bank:"Banque bénéficiaire",amount:"Montant",status:"Statut",
    help:"Besoin d’aide concernant ce transfert ?",cta:"Support & inquiries",noAccount:"Aucun compte DUTSTAR ni connexion requis.",
    disclaimer:"Cette notification confirme qu’une opération a été enregistrée dans DUTSTAR ; elle ne confirme pas un règlement bancaire externe."
  },
  es: {
    subject:"Notificación de transferencia DUTSTAR · {reference}", heading:"Notificación de transferencia de DUTSTAR BANK",
    intro:"{sender} ha registrado una instrucción de transferencia para usted.",
    reference:"Referencia",recipient:"Beneficiario",destination:"Destino",bank:"Banco beneficiario",amount:"Importe",status:"Estado",
    help:"¿Necesita ayuda con esta transferencia?",cta:"Support & inquiries",noAccount:"No necesita una cuenta DUTSTAR ni iniciar sesión.",
    disclaimer:"Esta notificación confirma que la operación se registró en DUTSTAR; no confirma una liquidación bancaria externa."
  },
  pt: {
    subject:"Notificação de transferência DUTSTAR · {reference}", heading:"Notificação de transferência DUTSTAR BANK",
    intro:"{sender} registou uma instrução de transferência para si.",
    reference:"Referência",recipient:"Beneficiário",destination:"Destino",bank:"Banco beneficiário",amount:"Valor",status:"Estado",
    help:"Precisa de ajuda com esta transferência?",cta:"Support & inquiries",noAccount:"Não precisa de uma conta DUTSTAR nem de iniciar sessão.",
    disclaimer:"Esta notificação confirma que a operação foi registada na DUTSTAR; não confirma uma liquidação bancária externa."
  },
  de: {
    subject:"DUTSTAR-Überweisungsmitteilung · {reference}", heading:"DUTSTAR BANK Überweisungsmitteilung",
    intro:"{sender} hat eine Überweisungsanweisung für Sie erfasst.",
    reference:"Referenz",recipient:"Empfänger",destination:"Zielland",bank:"Empfängerbank",amount:"Betrag",status:"Status",
    help:"Benötigen Sie Hilfe zu dieser Überweisung?",cta:"Support & inquiries",noAccount:"Kein DUTSTAR-Konto und keine Anmeldung erforderlich.",
    disclaimer:"Diese Mitteilung bestätigt die Erfassung des Vorgangs bei DUTSTAR; sie bestätigt keine externe Bankabwicklung."
  },
  ar: {
    subject:"إشعار تحويل DUTSTAR · {reference}", heading:"إشعار تحويل من DUTSTAR BANK",
    intro:"قام {sender} بتسجيل تعليمات تحويل لك.",
    reference:"المرجع",recipient:"المستفيد",destination:"الوجهة",bank:"بنك المستفيد",amount:"المبلغ",status:"الحالة",
    help:"هل تحتاج إلى مساعدة بشأن هذا التحويل؟",cta:"Support & inquiries",noAccount:"لا تحتاج إلى حساب DUTSTAR أو تسجيل الدخول.",
    disclaimer:"يؤكد هذا الإشعار تسجيل العملية في DUTSTAR؛ ولا يؤكد تسوية مصرفية خارجية."
  },
  zh: {
    subject:"DUTSTAR 转账通知 · {reference}", heading:"DUTSTAR BANK 转账通知",
    intro:"{sender} 已为您登记转账指令。",
    reference:"参考编号",recipient:"收款人",destination:"目的地",bank:"收款银行",amount:"金额",status:"状态",
    help:"需要有关此转账的帮助吗？",cta:"Support & inquiries",noAccount:"无需 DUTSTAR 账户或登录。",
    disclaimer:"此通知确认该操作已记录在 DUTSTAR 中；不代表外部银行结算已完成。"
  },
  hi: {
    subject:"DUTSTAR ट्रांसफ़र सूचना · {reference}", heading:"DUTSTAR BANK ट्रांसफ़र सूचना",
    intro:"{sender} ने आपके लिए ट्रांसफ़र निर्देश दर्ज किया है।",
    reference:"संदर्भ",recipient:"प्राप्तकर्ता",destination:"गंतव्य",bank:"प्राप्तकर्ता बैंक",amount:"राशि",status:"स्थिति",
    help:"इस ट्रांसफ़र में सहायता चाहिए?",cta:"Support & inquiries",noAccount:"DUTSTAR खाते या साइन-इन की आवश्यकता नहीं है।",
    disclaimer:"यह सूचना पुष्टि करती है कि लेन-देन DUTSTAR में दर्ज किया गया है; यह बाहरी बैंक निपटान की पुष्टि नहीं है।"
  },
  sw: {
    subject:"Taarifa ya uhamisho ya DUTSTAR · {reference}", heading:"Taarifa ya uhamisho ya DUTSTAR BANK",
    intro:"{sender} amekuandalia rekodi ya agizo la uhamisho.",
    reference:"Rejea",recipient:"Mpokeaji",destination:"Unakoenda",bank:"Benki ya mpokeaji",amount:"Kiasi",status:"Hali",
    help:"Unahitaji msaada kuhusu uhamisho huu?",cta:"Support & inquiries",noAccount:"Huhitaji akaunti ya DUTSTAR wala kuingia.",
    disclaimer:"Taarifa hii inathibitisha kuwa agizo limerekodiwa katika DUTSTAR; haithibitishi malipo ya benki ya nje."
  },
  it: {
    subject:"Notifica di trasferimento DUTSTAR · {reference}", heading:"Notifica di trasferimento DUTSTAR BANK",
    intro:"{sender} ha registrato un ordine di trasferimento per te.",
    reference:"Riferimento",recipient:"Beneficiario",destination:"Destinazione",bank:"Banca beneficiaria",amount:"Importo",status:"Stato",
    help:"Hai bisogno di assistenza per questo trasferimento?",cta:"Support & inquiries",noAccount:"Non è necessario un account DUTSTAR né effettuare l'accesso.",
    disclaimer:"Questa notifica conferma che l'operazione è stata registrata in DUTSTAR; non conferma un regolamento bancario esterno."
  },
  ja: {
    subject:"DUTSTAR 送金通知 · {reference}", heading:"DUTSTAR BANK 送金通知",
    intro:"{sender} 様からの送金指示が登録されました。",
    reference:"照会番号",recipient:"受取人",destination:"送金先",bank:"受取銀行",amount:"金額",status:"ステータス",
    help:"この送金についてサポートが必要ですか？",cta:"Support & inquiries",noAccount:"DUTSTAR アカウントやログインは不要です。",
    disclaimer:"この通知はDUTSTARに取引が記録されたことを示します。外部銀行での決済完了を示すものではありません。"
  }
};

function countryLanguage(country) {
  return COUNTRY_LANGUAGE[String(country || "").trim()] || "en";
}

async function translateTransferNotification(country, content) {
  const language = countryLanguage(country);
  if (language === "en") return { language, ...content };
  const apiKey = process.env.GOOGLE_TRANSLATE_API_KEY;
  if (apiKey) {
    try {
    const entries = Object.entries(content);
    const translated = await Promise.all(entries.map(async ([key, value]) => {
      if (!value) return [key, value];
      const response = await fetch("https://translation.googleapis.com/language/translate/v2?key=" + encodeURIComponent(apiKey), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: value, source: "en", target: language, format: "text" })
      });
      if (!response.ok) throw new Error("Translation provider returned HTTP " + response.status);
      const payload = await response.json();
      const text = payload?.data?.translations?.[0]?.translatedText;
      if (typeof text !== "string") throw new Error("Translation provider returned an invalid response");
      return [key, text];
    }));
    return { language, ...Object.fromEntries(translated) };
    } catch (error) { console.error("Transfer email translation failed; using safe fallback:", error.message); }
  }
  const dictionary = PHRASES[language] || PHRASES[language.split("-")[0]] || null;
  if (!dictionary) return { language: "en", ...content, translationFallback: true };
  const replace = (template, values) => String(template || "").replace(/\{(reference|sender)\}/g, (_, key) => values[key] || "");
  return {
    language,
    subject: replace(dictionary.subject, content),
    heading: dictionary.heading, intro: replace(dictionary.intro, content),
    referenceLabel: dictionary.reference, recipientLabel: dictionary.recipient,
    destinationLabel: dictionary.destination, bankLabel: dictionary.bank,
    amountLabel: dictionary.amount, statusLabel: dictionary.status,
    help: dictionary.help, cta: dictionary.cta, noAccount: dictionary.noAccount,
    disclaimer: dictionary.disclaimer,
    customMessage: content.customMessage || ""
  };
}

module.exports = { countryLanguage, translateTransferNotification };
