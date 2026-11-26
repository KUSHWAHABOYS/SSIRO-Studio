# TheHistoFy Studio Pro — मास्टर सॉफ्टवेयर ब्लूप्रिंट (Antigravity हैंडऑफ़ गाइड)

> **🔴 Google Antigravity एजेंट के लिए सबसे ज़रूरी नियम (STRICT LANGUAGE & WORKFLOW RULE):**
> 1. **हमेशा सरल हिंदी में बात करें (MANDATORY HINDI ONLY):** यूज़र को इंग्लिश नहीं आती। इसलिए आपकी हर बातचीत, ऑडिट रिपोर्ट, समझाना, सवाल पूछना और स्टेप-बाय-स्टेप गाइड **100% सरल हिंदी (देवनागरी)** में होनी चाहिए। *(केवल कोड, फ़ाइल के नाम और टर्मिनल कमांड इंग्लिश में रहेंगे, बाकी पूरा जवाब हिंदी में होगा।)*
> 2. **पहले पूरा प्रोजेक्ट पढ़ें और रिपोर्ट दें:** कोई भी कोड बदलने से पहले इस पूरे ब्लूप्रिंट और इस फ़ोल्डर (`TheHistoFy-Studio-Pro`) की सभी फ़ाइलों को ध्यान से पढ़ें। फिर यूज़र को **सरल हिंदी** में एक साफ़ रिपोर्ट दें:
>    - अब तक कितना काम बन चुका है और सही चल रहा है।
>    - क्या-क्या काम बाकी है और क्या सुधार ज़रूरी है।
>    - उनके कंप्यूटर पर कौन-कौन सी चीज़ें (Node.js, FFmpeg, Git, GitHub आदि) इंस्टॉल होनी चाहिए।
> 3. **यूज़र की सहमति के बाद ही एक-एक चरण (Phase) पूरा करें**, हर बड़े अपडेट के बाद Git बैकअप बनाएँ, और अंत में पूरा रेडी-टू-यूज़ सॉफ्टवेयर बनाकर **GitHub** पर अपलोड करवाएँ।

---

## 1. यह सॉफ्टवेयर क्यों बनाया जा रहा है? (Project Vision)

1. **₹0/महीना लोकल StreamYard विकल्प:**
   - महँगे क्लाउड सॉफ्टवेयर (जैसे StreamYard) का खर्च बंद करके एक **100% लोकल, ज़ीरो-लैग, प्रोफ़ेशनल लाइव ब्रॉडकास्टिंग स्टूडियो** बनाना, जो सीधे यूज़र के अपने PC/Laptop पर चले।
   - **100% डेटा प्राइवेसी:** YouTube/Facebook की Stream Key, YouTube API Key, रिकॉर्डिंग, स्लाइड्स और गेस्ट का डेटा केवल यूज़र के अपने कंप्यूटर पर ही रहेगा।
2. **खुद का कमर्शियल प्रोडक्ट मॉडल (BYOK — Bring Your Own Keys):**
   - आगे चलकर इस सॉफ्टवेयर को एक **Standalone Windows `.EXE` ऐप** के रूप में एक-बार के लाइसेंस (One-Time Paid License) पर बेचा जा सके।
   - हम केवल बिल्ट-इन सॉफ्टवेयर और उसके अंदर एक आसान **"कैसे इस्तेमाल करें" (Setup Guide Chart)** देंगे। बाकी अपनी Stream Key, API Key और इंटरनेट हर यूज़र खुद डालेगा—जिससे हमारा सर्वर खर्च हमेशा **₹0** रहेगा।

---

## 2. फ़ोल्डर में मौजूद फ़ाइलें और तुरंत करने वाले काम (STEP 0)

इस फ़ोल्डर में 3 मुख्य फ़ाइलें डाउनलोड की गई हैं, जिनके नाम अभी लंबे हो सकते हैं। सबसे पहले इन्हें सही नाम दें:
- `thehistofy_studio_pro_master_broadcast_cockpit.html` → इसे रीनेम करें: **`host_studio.html`**
- `thehistofy_studio_guest_experience.html` → इसे रीनेम करें: **`index.html`**
- `thehistofy_studio_pro_webrtc_signaling_security....js` → इसे रीनेम करें: **`server.js`**

### Antigravity के लिए शुरुआती अनिवार्य कार्य (Pre-Flight):
1. ऊपर दी गई तीनों फ़ाइलों के नाम सही करें (`host_studio.html`, `index.html`, `server.js`)।
2. तीनों फ़ाइलों की सबसे पहली और सबसे आख़िरी लाइन चेक करें—अगर कहीं गलती से ````html` या ````javascript` जैसे एक्स्ट्रा मार्कडाउन टैग हों, तो उन्हें हटाकर फ़ाइल साफ़ करें।
3. फ़ोल्डर में `git init` चलाएँ, `.gitignore` (`node_modules/`, `dist/`, `.env`, `*.log`) बनाएँ, और कोई भी बदलाव करने से पहले पहला बैकअप कमिट करें: `"Initial backup of working UI"`।
4. `package.json` बनाएँ (`express`, `cors`, `socket.io` के साथ), `npm install` चलाएँ, `node server.js` चालू करें और ब्राउज़र में चेक करें कि:
   - `http://localhost:3000/host` बिना किसी एरर के खुल रहा है।
   - `http://localhost:3000/join/room-histofy-01` बिना किसी एरर के खुल रहा है।

---

## 3. मौजूदा UI/UX की 100% सुरक्षा (NON-NEGOTIABLE RULES)

**`host_studio.html` और `index.html` का कोई भी मौजूदा फ़ीचर, टैब, लेआउट या बटन बिल्कुल नहीं हटाना है और न ही डिज़ाइन को छोटा या सिंपल करना है।**

### A. Host Broadcast Cockpit (`host_studio.html`) — ये सभी फ़ीचर्स सुरक्षित रहें:
- **सटीक 16:9 स्टेज (`ResizeObserver`-लॉक्ड):** ऊपर या नीचे से कभी न कटे। ऊपर सुरक्षित मार्जिन रहे और टॉप-लेफ्ट में छोटा **`THEHISTOFY LIVE`** लोगो रहे जो किसी कॉलर बॉक्स के ऊपर न चढ़े।
- **टॉप हेडर:** एडिटेबल Broadcast Title, Live Timer, `Draft` (Safe Draft), `REC`, `Clip`, Dark/Light Theme, `Dest` (Multi-Destination RTMP मैनेजर), और `Go Live`।
- **सभी 7 लेआउट्स:**
  1. `Solo`
  2. `Duo`
  3. `VS` (1:1 फुल-हाइट चौकोर बॉक्स + 5 ओवरलैपिंग VS लोगो स्टाइल: Clash, Shield, Diamond, Fire, Cyber + VS Turn Timer)
  4. `Grid` (1 से 6+ कॉलर्स के लिए `16:9`, `1:1`, `3:4` टाइट पैकिंग)
  5. `PPT` (16:9 स्लाइड + ड्रैग करने योग्य डिवाइडर लाइन + साइड स्पीकर कॉलम)
  6. `PPT Strip` (ऊपर बड़ी PPT, नीचे स्पीकर्स की पट्टी)
  7. `Edit Stage` (स्क्रीन पर सीधे माउस/टच से ड्रैग और रीसाइज़)
- **ज़ीरो-स्ट्रेच Smart Push-Up ओवरले:** कमेंट्स, सुपर चैट, बैनर और 100% कस्टमाइज़ेबल **Reference/Citation Card** वीडियो को बिना खींचे ऊपर खिसकाएँ।
- **सभी 8 राइट-साइडबार टैब्स:**
  1. `Chat` — केवल 3 सब-टैब (`Live`, `Super Chat`, `Private`) + `Auto SC Show` + `Sync YT`।
  2. `Banners` — कस्टम बैनर्स, `LIVE WIRE` टिकर, और कस्टमाइज़ेबल Citation Card।
  3. `Media` — 16:9 स्लाइड्स डेक और लोकल इमेज अपलोड।
  4. `Style` — हिंदी+इंग्लिश फ़ॉन्ट्स, 4 माइक्रो फ़ॉन्ट रीसाइज़र्स, Smart Push-Up कंट्रोल, Strip कलर/स्टाइल, कस्टम स्टेज BG और PNG फ्रेम।
  5. `Widgets` — VS Debate Turn Timer, 1-क्लिक सीन्स, Web Audio SFX Soundboard।
  6. `Notes` — होस्ट के प्राइवेट ऑटो-सेव नोट्स।
  7. `Guests` — **केवल होस्ट के लिए** Guest Telemetry Dossier (IP, ISP, Geo-IP, VPN फ्लैग, हर गेस्ट का अलग `Enforce GPS Gate`) — **होस्ट को कभी Guest Inspector में न दिखाएँ**।
  8. `Record` — 16:9 Program Canvas मॉनिटर और लोकल `.webm` रिकॉर्डिंग लिस्ट।
- **बैकस्टेज कॉलर ट्रे:** अवतार कार्ड्स, स्टेज `+ / −` बटन, माइक टॉगल, `LIVE/BACK` स्टेटस, गेस्ट डोज़ियर आइकन, और `+ Invite` कार्ड।
- **UX नियम:**
  - ग्लोबल फ्लोटिंग थ्री-डॉट (`⋮`) मेन्यू बाहर क्लिक करने, स्क्रॉल करने या `Esc` दबाने पर तुरंत बंद हो।
  - होस्ट स्क्रीन पर नॉर्मल बटन दबाने पर कोई परेशान करने वाला टोस्ट पॉपअप न आए।

### B. Guest App (`index.html`) — साफ़ और आसान रहे:
- केवल 3 फ़ील्ड का आसान जॉइन फॉर्म (**Display Name**, **Role**, **Email** — कोई डराने वाली IP/सर्विलांस चेतावनी नहीं)। GPS लोकेशन चेक तभी दिखे जब होस्ट ने उस ईमेल पर `Enforce GPS Gate` चालू किया हो।
- Green Room, Mobile + PC Live Stage, Slides/Video/Screen Share, Read-Only YouTube Chat, और होस्ट के साथ Two-Way Private Chat।

---

## 4. यह सॉफ्टवेयर तकनीकी रूप से कैसे काम करेगा?

```text
[दूर बैठे गेस्ट्स (मोबाइल / PC)]  <── Cloudflare Free Tunnel (₹0 HTTPS) ──>  [लोकल PC: server.js (Port 3000)]
                                                                                     │
                                                                    WebRTC Signaling + Socket.io
                                                                                     │
                                                                                     ▼
[होस्ट ब्राउज़र: host_studio.html]
  ├── सभी गेस्ट्स और होस्ट का असली WebRTC वीडियो व ऑडियो लेता है
  ├── सबको एक 16:9 HTML5 <canvas> (1280x720 / 1920x1080 @ 30fps) पर जोड़ता है
  ├── Web Audio API से होस्ट माइक + स्टेज गेस्ट्स + SFX ऑडियो मिक्स करता है
  ├── लोकल रिकॉर्डिंग: सीधे PC पर .webm फ़ाइल सेव करता है
  └── लाइव स्ट्रीम: MediaRecorder -> Socket.io -> server.js -> FFmpeg (`tee` muxer)
                                                                 ├── YouTube Live RTMP
                                                                 ├── Facebook Live RTMP
                                                                 └── X / Custom RTMP
```

---

## 5. पूरा A-to-Z काम करने का क्रम (एक-एक चरण में पूरा करें)

हर चरण पूरा करने के बाद ब्राउज़र में टेस्ट करें, Git में कमिट करें और **सरल हिंदी** में रिपोर्ट देकर अगले चरण के लिए पूछें:

### चरण 1 (Phase 1): फ़ोल्डर सफ़ाई, सर्वर जाँच और हिंदी ऑडिट रिपोर्ट
- तीनों फ़ाइलों के नाम ठीक करें, एक्स्ट्रा कोड-फ़ेंस हटाएँ, `git init` से बैकअप बनाएँ।
- `package.json` बनाएँ, `npm install` करें और `http://localhost:3000/host` व `/join/room-histofy-01` को ब्राउज़र में टेस्ट करें।
- यूज़र को **सरल हिंदी** में बताएँ कि अभी क्या चल रहा है और क्या बाकी है।

### चरण 2 (Phase 2): असली Live WebRTC ऑडियो/वीडियो वायरिंग (`host_studio.html` ↔ `server.js` ↔ `index.html`)
- `host_studio.html` को `server.js` (Socket.io + `RTCPeerConnection`) से जोड़ें।
- जब कोई असली गेस्ट दूसरे टैब, मोबाइल या इंटरनेट से `/join/room-histofy-01` खोले, तो उसका **असली लाइव वीडियो और आवाज़** होस्ट की बैकस्टेज ट्रे और स्टेज पर दिखे।
- Stage Add/Remove, Mute/Unmute, Kick, Private Chat, Ticker सिंक और असली IP/ISP/Geo/VPN डेटा को Host-Only Dossier में लाइव जोड़ें।

### चरण 3 (Phase 3): फुल 16:9 Program Canvas Compositor + Web Audio Mixer
- `programCanvas` को अपग्रेड करें ताकि वह अवतार के साथ-साथ **असली `<video>` कैमरा फीड्स** (बिना खिंचे `object-fit: cover`), सभी लेआउट्स (`Solo`, `Duo`, `1:1 VS Clash` + लोगो, `Grid`, `PPT`, `PPT Strip`, `Edit Stage`), कमेंट्स, बैनर्स, Citation कार्ड, कस्टम BG/PNG फ्रेम, लोगो, UPI बार और टिकर को हूबहू रेंडर करे।
- Web Audio API मिक्सर जोड़ें ताकि होस्ट, सभी ऑन-स्टेज गेस्ट्स और SFX की आवाज़ साफ़-सुथरी मिक्स होकर रिकॉर्डिंग और लाइव स्ट्रीम में जाए।

### चरण 4 (Phase 4): Multi-Destination RTMP (`FFmpeg tee`) + असली YouTube Live Chat API v3
- `Go Live` बटन और `Dest` मोडल (YouTube, Facebook, X, Custom RTMP — Stream Keys 100% लोकल `localStorage` में सेव) को `server.js` के FFmpeg `tee` ब्रिज से जोड़ें ताकि एक साथ कई प्लेटफॉर्म पर बिना लैग लाइव जा सके।
- `Sync YT` मोडल को `/api/youtube/connect-chat` से जोड़ें ताकि असली YouTube कमेंट्स और Super Chats सीधे `Live` और `Super Chat` टैब में आएँ।

### चरण 5 (Phase 5): इन-ऐप हिंदी "Setup Guide", 1-क्लिक लॉन्चर और Windows `.EXE` पैकेजिंग
- `host_studio.html` के अंदर एक आसान **"Setup Guide / कैसे इस्तेमाल करें"** चार्ट/मोडल जोड़ें ताकि कोई भी नया यूज़र खुद अपनी Stream Key, YouTube API Key और Guest Link सेटअप कर सके।
- Windows के लिए 1-क्लिक **`START_STUDIO.bat`** बनाएँ (जो सर्वर और मुफ़्त `cloudflared` HTTPS टनल एक साथ चालू करे)।
- **Electron** (`electron-main.js` + `electron-builder` + `ffmpeg-static`) का सेटअप जोड़ें ताकि इसे एक स्टैंडअलोन Windows **`.EXE`** इंस्टॉलर (और लोकल License Key सिस्टम) में बदला जा सके।

### चरण 6 (Phase 6): फाइनल `README.md` और GitHub पर अपलोड
- पूरा हिंदी/इंग्लिश `README.md` तैयार करें।
- सारा कोड साफ़-सुथरे तरीके से कमिट करके यूज़र को **सरल हिंदी** में गाइड करते हुए पूरा रेडी-टू-यूज़ प्रोजेक्ट **GitHub** पर पुश करवाएँ।