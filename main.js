const {
    app,
    BrowserWindow,
    dialog,
    ipcMain,
    shell,
    Tray,
    Menu,
    nativeImage,
    Notification,
    clipboard,
    screen,
    safeStorage,
    powerMonitor,
    net: electronNet
} = require("electron");

// Используем встроенную сеть Electron (Chromium).
// Системные настройки прокси применяются автоматически.
// The default session always follows Windows. The separate, nonpersistent
// session is only used for opted-in users and trusted SkyNix destinations.
let backupSession,proxyRefresh,lastProxyRefresh=0;
const fallbackUntil=new Map();
const serviceHosts=new Set(["skynix-roles.skynix.workers.dev","discord.skynix.workers.dev","skynix-moderation.skynix.workers.dev","builds.skynix.workers.dev"]);
const networkHosts=["discord.com","discordapp.com","github.com","githubusercontent.com","googleusercontent.com","drive.google.com","drive.usercontent.google.com","yandex.net","yandex.ru","yandex.com","ely.by","auth.tlauncher.org","minecraftservices.com","sessionserver.mojang.com","textures.minecraft.net","identitytoolkit.googleapis.com"];
function trustedNetworkUrl(text){
    try{
        const u=new URL(text);
        if(u.username||u.password||u.port||u.protocol!=="https:")return null;
        return serviceHosts.has(u.hostname)||networkHosts.some(h=>u.hostname===h||u.hostname.endsWith("."+h))?u:null;
    }catch{return null}
}
function refreshSystemProxy(){
    if(proxyRefresh)return proxyRefresh;
    if(Date.now()-lastProxyRefresh<3000)return Promise.resolve();
    lastProxyRefresh=Date.now();
    fallbackUntil.clear();
    proxyRefresh=require("electron").session.defaultSession.forceReloadProxyConfig().catch(()=>{}).finally(()=>proxyRefresh=null);
    return proxyRefresh;
}
async function canRetryDirect(u){
    if(!u||!readSettings().directFallback)return false;
    const route=await require("electron").session.defaultSession.resolveProxy(u.href).catch(()=>"");
    return /^(PROXY|HTTPS?|SOCKS[45]?) /i.test(route);
}
async function directFetch(url,options){
    if(!backupSession)backupSession=(async()=>{
        const ses=require("electron").session.fromPartition("sky-reserve",{cache:false});
        await ses.setProxy({mode:"direct"});
        return ses;
    })().catch(e=>{backupSession=null;throw e});
    return (await backupSession).fetch(url,{...options,credentials:"omit",referrerPolicy:"no-referrer"});
}
function safeRepeat(u,method){
    return method==="GET"||method==="HEAD"||(method==="POST"&&(
        (u.hostname==="discord.skynix.workers.dev"&&u.pathname==="/api/auth/telegram-status")||
        (u.hostname==="skynix-roles.skynix.workers.dev"&&u.pathname==="/ticket")));
}
function blocked(r,u){
    if(r.headers.get("X-SkyNix-Partial")||r.headers.get("cf-mitigated")==="challenge")return true;
    if(r.status===403)return !(serviceHosts.has(u.hostname)&&r.headers.get("content-type")?.includes("application/json"));
    return [407,500,502,503,504,520,521,522,523,524].includes(r.status);
}
// Limit only the time to response headers. A large ZIP must keep its caller's download timeout.
async function headersWithin(send,options,ms){
    const c=new AbortController();
    const timer=setTimeout(()=>c.abort(),ms);
    try{return await send({...options,signal:options.signal?AbortSignal.any([options.signal,c.signal]):c.signal})}
    finally{clearTimeout(timer)}
}
async function networkFetch(input,options={}){
    const u=trustedNetworkUrl(String(input)),method=(options.method||"GET").toUpperCase();
    const system=opts=>electronNet.fetch(input,opts);
    if(!u||!readSettings().directFallback||!(await canRetryDirect(u)))return system(options);
    const direct=opts=>directFetch(input,opts);
    const active=fallbackUntil.get(u.origin)>Date.now();
    // Never replay mutations, OAuth codes or refresh tokens after an ambiguous failure.
    if(!safeRepeat(u,method))return active&&serviceHosts.has(u.hostname)?direct(options):system(options);
    let primary,failure;
    try{
        primary=await headersWithin(active?direct:system,options,5500);
        if(!blocked(primary,u))return primary;
    }catch(e){
        if(options.signal?.aborted||/CERT_|SSL_/.test(e.message))throw e;
        failure=e;
    }
    fallbackUntil.delete(u.origin);
    if(!active&&!readSettings().directFallback){
        if(primary)return primary;
        throw failure;
    }
    try{
        const reserve=await (active?system:direct)(options);
        if(!primary||(!blocked(reserve,u)&&(reserve.ok||!primary.ok))){
            await primary?.body?.cancel().catch(()=>{});
            if(!active&&reserve.ok&&!blocked(reserve,u))fallbackUntil.set(u.origin,Date.now()+90000);
            return reserve;
        }
        await reserve.body?.cancel().catch(()=>{});
    }catch(e){if(!primary)throw e}
    return primary;
}
ipcMain.handle("sky-api-fetch",async(event,req)=>{
    const u=trustedNetworkUrl(req?.url);
    if(event.sender!==mainWindow?.webContents||!u||!serviceHosts.has(u.hostname)||
        !["GET","POST"].includes(req.method)||u.hostname==="builds.skynix.workers.dev"||
        !(u.hostname==="skynix-roles.skynix.workers.dev"?u.pathname==="/ticket":u.pathname.startsWith("/api/")))return null;
    const headers={};
    for(const [k,v] of Object.entries(req.headers||{})){
        if(["content-type","authorization","x-discord-session"].includes(k.toLowerCase()))headers[k]=v;
    }
    const r=await networkFetch(u.href,{method:req.method,headers,body:req.body||undefined,redirect:"error",signal:AbortSignal.timeout(20000)});
    return {status:r.status,body:await r.text(),type:r.headers.get("content-type")||"application/json"};
});
ipcMain.handle("sky-network-refresh",async event=>{
    if(event.sender===mainWindow?.webContents)await refreshSystemProxy();
});


let directRoles=null;
function closeDirectRoles(){
    const old=directRoles;
    directRoles=null;
    old?.close();
}
ipcMain.handle("roles-direct",async(event,ticket)=>{
    const sender=event.sender;
    if(sender!==mainWindow?.webContents||typeof ticket!=="string"||
       !/^\d{15,22}\.\d{13}\.[a-f0-9]{64}$/.test(ticket)||
       ticket.split(".")[0]!==discordSession?.userId||
       !(await canRetryDirect(new URL("https://skynix-roles.skynix.workers.dev/live"))))return false;
    if(!readSettings().directFallback||sender.isDestroyed())return false;
    closeDirectRoles();
    const ws=new (require("undici").WebSocket)("wss://skynix-roles.skynix.workers.dev/live?t="+ticket);
    directRoles=ws;
    const emit=type=>{if(!sender.isDestroyed()&&directRoles===ws)sender.send("roles-direct-event",ticket,type)};
    ws.onopen=()=>emit("open");
    ws.onmessage=e=>{if(["changed","pong"].includes(e.data))emit(e.data)};
    ws.onerror=()=>{emit("close");if(directRoles===ws)closeDirectRoles()};
    ws.onclose=()=>{emit("close");if(directRoles===ws)directRoles=null};
    return true;
});
ipcMain.on("roles-direct-control",(event,ticket,command)=>{
    if(event.sender!==mainWindow?.webContents||!directRoles||directRoles.url!=="wss://skynix-roles.skynix.workers.dev/live?t="+ticket)return;
    if(command==="close")closeDirectRoles();
    else if(command==="ping"&&directRoles.readyState===1)directRoles.send("ping");
});
ipcMain.handle("sky-route-check",async event=>{
    if(event.sender!==mainWindow?.webContents)return [];
    return Promise.all([
        ["SkyNix","https://discord.skynix.workers.dev/api/auth/config",200],
        ["Discord","https://discord.com/api/v10/gateway",200],
        ["Telegram","https://skynix-moderation.skynix.workers.dev/api/profile/telegram",401],
        ["Сборки","https://builds.skynix.workers.dev/api/builds/list",401],
        ["Роли","https://skynix-roles.skynix.workers.dev/health",200]
    ].map(async ([name,url,status])=>{
        async function probe(send){
            try{
                const r=await send(url,{signal:AbortSignal.timeout(6000),credentials:"omit",redirect:"error",cache:"no-store"});
                const data=await r.json().catch(()=>null);
                return r.status===status&&data?"доступен":"ошибка "+(Number(data?.code)||r.status);
            }catch{return "нет связи"}
        }
        const normal=await probe((url,opts)=>electronNet.fetch(url,opts));
        let result=name+" — "+normal;
        if(normal!=="доступен"&&await canRetryDirect(new URL(url))){
            const alt=await probe(directFetch);
            result+=" · напрямую — "+alt;
            if(alt==="доступен")fallbackUntil.set(new URL(url).origin,Date.now()+90000);
        }
        return result;
    }));
});

let renewalJob=null;
async function renewLogin(force){
    const s=discordSession;
    if(!s?.ticket||(!force && s.expiresAt>Date.now()+240000))return;
    if(renewalJob)return renewalJob;
    renewalJob=(async()=>{
        const r=await networkFetch(WORKER_URL+"/api/auth/renew",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({ticket:s.ticket,accessToken:s.accessToken,force}),signal:AbortSignal.timeout(15000)});
        if(!r.ok)return;
        const {session}=await r.json();
        if(session?.ticket===s.ticket && discordSession?.ticket===s.ticket && session.userId===s.userId && session.accessToken!==s.accessToken){
            discordSession=session;saveDiscordSession(session);sendDiscordSession(session);
        }
    })().finally(()=>renewalJob=null);
    return renewalJob;
}
ipcMain.handle("session-sync",async(event,s)=>{
    if(event.sender!==mainWindow?.webContents || !s?.userId || !s.accessToken || !Number.isFinite(s.expiresAt))throw Error("Некорректный сеанс");
    const was=discordSession;
    if(discordSession?.accessToken!==s.accessToken){
        const r=await networkFetch(WORKER_URL+"/api/discord/me",{headers:{Authorization:"Bearer "+Buffer.from(JSON.stringify(s)).toString("base64")},signal:AbortSignal.timeout(15000)});
        if(!r.ok)throw Error("Повторите вход через несколько секунд.");
        s=(await r.json()).session;
    }
    if(!s || was!==discordSession)throw Error("Сеанс изменился");
    if(JSON.stringify(discordSession)!==JSON.stringify(s)){discordSession=s;saveDiscordSession(s);}
    discordLogoutRequested=false;
});
globalThis.fetch=async (input,init={})=>{
    const url=String(input),headers=new Headers(init.headers);
    const get=(init.method||"GET")==="GET";
    const auth=/^https:\/\/(discord|builds|skynix-moderation)\.skynix\.workers\.dev\//.test(url) && (headers.has("Authorization")||headers.has("X-Discord-Session"));
    const uid=discordSession?.userId;
    let refreshRejected=false;
    for(let i=0;i<3;i++){
        if(auth&&uid){
            await renewLogin(refreshRejected).catch(()=>{});
            if(discordSession?.userId!==uid)throw Error("Аккаунт изменился");
            if(headers.has("Authorization"))headers.set("Authorization","Bearer "+getEncodedDiscordSession());
            if(headers.has("X-Discord-Session"))headers.set("X-Discord-Session",getEncodedDiscordSession());
        }
        try{
            const r=await networkFetch(input,{...init,headers,signal:init.signal||AbortSignal.timeout(30000)});
            if(i===2 || !((get&&[502,503,504].includes(r.status))||(auth&&r.status===401&&i===0)))return r;
            refreshRejected=r.status===401;
            await r.body?.cancel().catch(()=>{});
        }catch(e){
            if(!get||i===2||init.signal?.aborted)throw e;
            if(i===0)try{await require("electron").session.defaultSession.forceReloadProxyConfig()}catch{}
        }
        await new Promise(resolve=>setTimeout(resolve,400*(i+1)));
    }
};


console.log("[Network] Using Electron Chromium network");

const {
    autoUpdater
} = require("electron-updater");

const log = require("electron-log");

const fs = require("fs");
const path = require("path");
const net = require("net");

const {
    spawn
} = require("child_process");

// ============================================================
// SKY NIX
// main.js
// Version 27.0.0
// ============================================================

// CONFIG
const APP_VERSION = "27.0.0";
const WORKER_URL = "https://discord.skynix.workers.dev";
const TELEGRAM_WORKER_URL = "https://skynix-moderation.skynix.workers.dev";
const DISCORD_LOGIN_URL = "https://discord.skynix.workers.dev/api/discord/login";
const WIKI_URL = "https://wiki.skynix-team.ru";
const YOUTUBE_URL = "https://www.youtube.com/@SenyaMelnik_Games";
const APPLICATION_URL = "https://skynix-team.ru";
const APPLICATION_BOT_URL = "https://t.me/Applications_SkyNix_BOT";
const MINECRAFT_IP = "26.87.154.25";
const MINECRAFT_HOST = "play.skynix";

// Адрес туннеля playit.gg — приложение узнаёт его IP при настройке
const MINECRAFT_TUNNEL_HOST = "vivo-rewrite.tun.ply.gg";

// Прямой адрес с SRV-записью в DNS домена skynix-team.ru: игрок вводит его в Minecraft,
// клиент сам находит туннель. Без hosts, без локального перехода и без лишнего звена.
const MINECRAFT_DOMAIN = "play.skynix-team.ru";

// Если прямой адрес ещё не готов, используется локальный переход.
// Адрес 127.77.0.1 (а не 127.0.0.1), чтобы не занимать порт, нужный другим программам.
const MINECRAFT_LOOPBACK = "127.77.0.1";

// HOSTS
const HOSTS = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "drivers",
    "etc",
    "hosts"
);

// VARIABLES
let mainWindow = null;
let tray = null;
let buildTrayMenu = null;
let isQuitting = false;
let startedAtWindowsLogin = false;
let USER_DATA = null;
let DISCORD_SESSION_FILE = null;
let discordSession = null;
let discordLogoutRequested = false;
let wikiWindow = null;
let updateDownloaded = false;
let updatePromptShown = false;

// ============================================================
// SINGLE INSTANCE
// ============================================================

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
    app.exit(0);
    return;
}

// ============================================================
// DETECT WINDOWS AUTOSTART
// ============================================================

function isWindowsAutostart() {
    if (process.platform !== "win32") {
        return false;
    }

    const args = process.argv.map(
        argument => String(argument).toLowerCase()
    );

    return args.includes("--autostart");
}

// ============================================================
// PROTOCOL URL FROM COMMAND LINE
// ============================================================

function getProtocolUrlFromArgs(argv) {
    if (!Array.isArray(argv)) return null;

    for (const argument of argv) {
        if (
            typeof argument === "string" &&
            /^skynix:\/\//i.test(argument)
        ) {
            return argument;
        }
    }

    return null;
}

// ============================================================
// DISCORD CALLBACK
// ============================================================

// Время, в течение которого ждём возврат из браузера после нажатия «Войти».
// Любая страница может вызвать skynix://..., поэтому чужие вызовы игнорируем.
let discordLoginPendingUntil = 0;
let discordLoginState = null;

// Renderer announces readiness after installing its listener, including on cold launch.
let googleReceiver=null;
let pendingGoogleUrl="";
function flushGoogle(){
    const wc=mainWindow?.webContents;
    if(!pendingGoogleUrl||!wc||wc.isDestroyed()||googleReceiver!==wc)return;
    wc.send("google-return",pendingGoogleUrl);
    pendingGoogleUrl="";
    log.info("Google: возврат передан окну входа");
}
ipcMain.on("google-ready",event=>{
    if(event.sender!==mainWindow?.webContents)return;
    googleReceiver=event.sender;
    flushGoogle();
});
function handleDiscordCallback(callbackUrl) {
    if(typeof callbackUrl!=="string"||callbackUrl.length>16000)return;
    let uri;
    try{uri=new URL(callbackUrl)}catch{return}
    if(uri.protocol!=="skynix:"||uri.username||uri.password||uri.port||!["","/"].includes(uri.pathname))return;
    if(uri.hostname.toLowerCase()==="google"){
        pendingGoogleUrl="skynix://google?"+uri.searchParams.toString();
        flushGoogle();
        return;
    }
    if(uri.hostname.toLowerCase()!=="login")return;

    if (Date.now() > discordLoginPendingUntil) {
        log.warn("Discord callback отклонён: вход не запускался из приложения.");
        return;
    }

    discordLoginPendingUntil = 0;

    try {
        const parsed = new URL(callbackUrl);

        // Ответ принимаем только на вход, начатый в этом приложении (параметр state)
        if (!discordLoginState || parsed.searchParams.get("state") !== discordLoginState) {
            log.warn("Discord callback отклонён: не совпал state.");
            return;
        }

        discordLoginState = null;

        const encodedSession =
            parsed.searchParams.get("session");

        if (!encodedSession) {
            log.error(
                "Discord callback: session отсутствует."
            );

            return;
        }

        if (discordLogoutRequested) {
            log.info(
                "Discord callback проигнорирован после logout."
            );

            return;
        }

        const session = JSON.parse(
            Buffer
                .from(encodedSession, "base64")
                .toString("utf8")
        );

        if (!session || typeof session !== "object" || Array.isArray(session)) {
            throw new Error("Некорректные данные входа.");
        }

        discordSession = session;

        saveDiscordSession(session);

        if (mainWindow) {
            mainWindow.webContents.send(
                "discord-session",
                encodedSession
            );
        }
    }
    catch (error) {
        log.error(
            "Ошибка Discord callback:",
            error
        );

        if (mainWindow) {
            dialog.showErrorBox(
                "Discord",
                "Не удалось обработать авторизацию Discord.\n\n" +
                error.message
            );
        }
    }
}

// ============================================================
// PROTOCOL REGISTRATION
// ============================================================

function registerProtocol() {
    try {
        if (process.platform !== "win32") return;

        if (!app.isPackaged) {
            app.setAsDefaultProtocolClient(
                "skynix",
                process.execPath,
                [path.resolve(process.argv[1])]
            );
        }
        else {
            app.setAsDefaultProtocolClient(
                "skynix"
            );
        }

        log.info(
            "SkyNix protocol registered."
        );
    }
    catch (error) {
        log.error(
            "Ошибка регистрации skynix://",
            error
        );
    }
}

// ============================================================
// USER DATA
// ============================================================

function initializeUserData() {
    USER_DATA = app.getPath(
        "userData"
    );

    DISCORD_SESSION_FILE = path.join(
        USER_DATA,
        "discord-session.json"
    );
}

// ============================================================
// SETTINGS (автозапуск, сворачивание в трей)
// ============================================================

function settingsPath() {
    return path.join(app.getPath("userData"), "settings.json");
}

const EN_TEXT = {
    "Открыть SkyNix": "Open SkyNix",
    "Выйти из SkyNix": "Quit SkyNix",
    "Вы были замучены": "You were muted",
    "С вас снят мут": "Your mute was lifted",
    "Вы были забанены": "You were banned",
    "Вы были разбанены": "You were unbanned",
    "Мут": "Mute",
    "Размут": "Unmute",
    "Бан": "Ban",
    "Разбан": "Unban",
    "Кем": "By",
    "Что именно": "Action",
    "Срок": "Duration",
    "Без срока": "Permanent",
    "Причина": "Reason",
    "Не указана": "Not specified",
    "Модератор": "Moderator",
    "Действие модерации": "Moderation action",
    "Новости · группа Telegram": "News · Telegram group",
    "Новости · группа Discord": "News · Discord group",
    "SkyNix Новобранцы": "SkyNix Recruits"
};

function currentLang() {
    try {
        return readSettings().lang === "en" ? "en" : "ru";
    } catch {
        return "ru";
    }
}

function L(text) {
    return currentLang() === "en" && EN_TEXT[text] ? EN_TEXT[text] : text;
}

// Категории уведомлений и общие настройки показа
const NOTIFY_DEFAULT = { moderation: true, news: true, shoots: true, builds: true, desktop: true, sound: false };

function readSettings() {
    const defaults = {
        autostart: true,
        directFallback: false,
        closeToTray: true,
        lang: "ru",
        startMinimized: false,
        onGameLaunch: "nothing",
        pollMode: "balanced",
        notify: { ...NOTIFY_DEFAULT }
    };

    try {
        const raw = JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
        const notify = { ...NOTIFY_DEFAULT };

        if (raw.notify && typeof raw.notify === "object") {
            for (const key of Object.keys(NOTIFY_DEFAULT)) {
                if (typeof raw.notify[key] === "boolean") notify[key] = raw.notify[key];
            }
        }

        return {
            autostart: raw.autostart !== false,
            directFallback:raw.directFallback===true,
            closeToTray: raw.closeToTray !== false,
            lang: raw.lang === "en" ? "en" : "ru",
            startMinimized: raw.startMinimized === true,
            onGameLaunch: ["nothing", "minimize", "tray"].includes(raw.onGameLaunch) ? raw.onGameLaunch : "nothing",
            pollMode: ["saver", "balanced", "instant"].includes(raw.pollMode) ? raw.pollMode : "balanced",
            notify
        };
    } catch {
        return defaults;
    }
}

function notifyAllowed(category) {
    const notify = readSettings().notify;

    return notify.desktop && notify[category] !== false;
}

function notifySilent() {
    return !readSettings().notify.sound;
}

function writeSettings(value) {
    try {
        fs.writeFileSync(settingsPath(), JSON.stringify(value));
    } catch (error) {
        log.warn("Не удалось сохранить настройки:", error && error.message);
    }
}

// ============================================================
// WINDOWS AUTOSTART
// ============================================================

function setupWindowsAutostart() {
    if (process.platform !== "win32") {
        return;
    }

    try {
        app.setLoginItemSettings({
            openAtLogin: readSettings().autostart,
            openAsHidden: true,
            args: [
                "--autostart"
            ]
        });

        const loginSettings =
            app.getLoginItemSettings();

        startedAtWindowsLogin =
            Boolean(
                isWindowsAutostart()
            );

        log.info(
            "Windows autostart:",
            loginSettings.openAtLogin
        );

        log.info(
            "SkyNix started by Windows autostart:",
            startedAtWindowsLogin
        );
    }
    catch (error) {
        log.error(
            "Ошибка настройки автозапуска Windows:",
            error
        );
    }
}

// ============================================================
// TRAY
// ============================================================

function createTray() {
    if (tray) return;

    try {
        let trayIcon;

        const iconPath = path.join(
            __dirname,
            "assets",
            "icon.ico"
        );

        if (fs.existsSync(iconPath)) {
            trayIcon =
                nativeImage.createFromPath(
                    iconPath
                );
        }
        else if (
            process.platform === "win32" &&
            app.isPackaged
        ) {
            trayIcon =
                nativeImage.createFromPath(
                    process.execPath
                );
        }

        if (
            !trayIcon ||
            trayIcon.isEmpty()
        ) {
            trayIcon =
                nativeImage.createEmpty();
        }

        tray =
            new Tray(trayIcon);

        tray.setToolTip(
            "SkyNix"
        );

        buildTrayMenu = () => {
        const contextMenu =
            Menu.buildFromTemplate([
                {
                    label: L("Открыть SkyNix"),
                    click: () => {
                        showMainWindow();
                    }
                },
                {
                    type: "separator"
                },
                {
                    label: L("Выйти из SkyNix"),
                    click: () => {
                        isQuitting = true;
                        app.quit();
                    }
                }
            ]);

        tray.setContextMenu(
            contextMenu
        );
        };
        buildTrayMenu();

        tray.on(
            "click",
            () => {
                showMainWindow();
            }
        );

        tray.on(
            "double-click",
            () => {
                showMainWindow();
            }
        );

        log.info(
            "SkyNix tray создан."
        );
    }
    catch (error) {
        log.error(
            "Ошибка создания SkyNix tray:",
            error
        );
    }
}

// ============================================================
// SHOW MAIN WINDOW
// ============================================================

function showMainWindow() {
    if (!mainWindow) {
        createWindow();

        return;
    }

    if (
        mainWindow.isMinimized()
    ) {
        mainWindow.restore();
    }

    mainWindow.show();
    mainWindow.focus();
}

// ============================================================
// LOAD DISCORD SESSION
// ============================================================


// Файл сессии шифруется средствами Windows (DPAPI): другой пользователь ПК,
// резервная копия или украденная папка данных его не прочитают.
function encodeSessionFile(json) {
    try {
        if (safeStorage.isEncryptionAvailable()) {
            return "enc1:" + safeStorage.encryptString(json).toString("base64");
        }
    }
    catch { }

    return json;
}

function decodeSessionFile(content) {
    if (content.startsWith("enc1:")) {
        return safeStorage.decryptString(Buffer.from(content.slice(5), "base64"));
    }

    return content;
}

function loadDiscordSession() {
    if (!DISCORD_SESSION_FILE) {
        return null;
    }

    try {
        if (
            !fs.existsSync(
                DISCORD_SESSION_FILE
            )
        ) {
            return null;
        }

        const content =
            fs.readFileSync(
                DISCORD_SESSION_FILE,
                "utf8"
            );

        if (!content.trim()) {
            return null;
        }

        return JSON.parse(decodeSessionFile(content));
    }
    catch (error) {
        log.error(
            "Ошибка загрузки Discord:",
            error
        );

        return null;
    }
}

// ============================================================
// SAVE DISCORD SESSION
// ============================================================

function saveDiscordSession(session) {
    if (!DISCORD_SESSION_FILE) {
        return;
    }

    try {
        fs.writeFileSync(
            DISCORD_SESSION_FILE,
            encodeSessionFile(JSON.stringify(session)),
            "utf8"
        );
    }
    catch (error) {
        log.error(
            "Ошибка сохранения Discord:",
            error
        );
    }
}

// ============================================================
// DELETE DISCORD SESSION
// ============================================================

function deleteDiscordSession() {
    if (!DISCORD_SESSION_FILE) {
        return;
    }

    try {
        if (
            fs.existsSync(
                DISCORD_SESSION_FILE
            )
        ) {
            fs.unlinkSync(
                DISCORD_SESSION_FILE
            );
        }
    }
    catch (error) {
        log.error(
            "Ошибка удаления Discord:",
            error
        );
    }
}

// ============================================================
// TELEGRAM REQUEST
// ============================================================

async function telegramRequest(
    endpoint,
    options = {}
) {
    // Вместо общего секрета — вход через Discord (проверяется на сервере)
    if (!discordSession) {
        throw new Error(
            "Не выполнен вход через Discord."
        );
    }

    const headers = {
        ...(options.headers || {}),
        "X-Discord-Session":
            getEncodedDiscordSession(),
        "Content-Type":
            "application/json"
    };

    const response =
        await fetch(
            TELEGRAM_WORKER_URL +
            endpoint,
            {
                ...options,
                headers
            }
        );

    const text =
        await response.text();

    let data;

    try {
        data =
            JSON.parse(text);
    }
    catch {
        throw new Error(
            /error code: 1101/i.test(text)?"Сбой сервиса Telegram (Cloudflare 1101).":"Некорректный ответ сервиса Telegram (HTTP "+response.status+")."
        );
    }

    if (
        !response.ok ||
        data.ok === false
    ) {
        throw new Error(
            data.error ||
            "Ошибка Telegram Worker."
        );
    }

    return data;
}

// ============================================================
// GET TELEGRAM MEMBERS
// ============================================================

async function getTelegramMembers() {
    const data =
        await telegramRequest(
            "/api/members",
            {
                method: "GET"
            }
        );

    if (
        !Array.isArray(
            data.members
        )
    ) {
        throw new Error(
            "Telegram Worker не вернул список участников."
        );
    }

    return data.members;
}

// ============================================================
// IPC - TELEGRAM GET MEMBERS
// ============================================================

ipcMain.handle(
    "telegram-get-members",
    async () => {
        try {
            return await getTelegramMembers();
        }
        catch (error) {
            log.error(
                "Telegram get members error:",
                error
            );

            throw new Error(
                error.message
            );
        }
    }
);

// ============================================================
// TELEGRAM MODERATION
// ============================================================

async function telegramModeration(data) {
    if (
        !data ||
        typeof data !== "object"
    ) {
        throw new Error(
            "Некорректные данные модерации Telegram."
        );
    }

    const action =
        String(
            data.action || ""
        ).trim();

    if (!action) {
        throw new Error(
            "Не указано действие модерации Telegram."
        );
    }

    let telegramUserId =
        data.telegram_user_id ??
        data.telegramUserId ??
        data.user_id ??
        data.id;

    if (
        telegramUserId &&
        typeof telegramUserId === "object"
    ) {
        telegramUserId =
            telegramUserId.id ??
            telegramUserId.user_id ??
            telegramUserId.telegram_user_id ??
            null;
    }

    const userId =
        Number(
            telegramUserId
        );

    if (
        !Number.isFinite(userId) ||
        userId <= 0
    ) {
        throw new Error(
            "Не выбран пользователь Telegram."
        );
    }

    const reason =
        String(
            data.reason || ""
        ).trim();

    if (!reason) {
        throw new Error(
            "Укажите причину."
        );
    }

    const body = {
        action,
        telegram_user_id:
            userId,
        reason,
        moderator:
            data.moderator ||
            "SkyNix"
    };

    if (action === "mute") {
        let durationMs =
            data.duration_ms ??
            data.duration ??
            null;

        if (
            typeof durationMs === "string"
        ) {
            durationMs =
                durationMs.trim();
        }

        if (
            typeof durationMs === "string" &&
            /^(\d+)\s*(s|m|h|d)$/i.test(
                durationMs
            )
        ) {
            const match =
                durationMs.match(
                    /^(\d+)\s*(s|m|h|d)$/i
                );

            const value =
                Number(
                    match[1]
                );

            const unit =
                match[2].toLowerCase();

            if (unit === "s") {
                durationMs =
                    value * 1000;
            }
            else if (unit === "m") {
                durationMs =
                    value *
                    60 *
                    1000;
            }
            else if (unit === "h") {
                durationMs =
                    value *
                    60 *
                    60 *
                    1000;
            }
            else if (unit === "d") {
                durationMs =
                    value *
                    24 *
                    60 *
                    60 *
                    1000;
            }
        }
        else {
            durationMs =
                Number(
                    durationMs
                );
        }

        if (
            !Number.isFinite(
                durationMs
            ) ||
            durationMs <= 0
        ) {
            throw new Error(
                "Укажите конкретное время мута."
            );
        }

        const MAX_MUTE_MS =
            28 *
            24 *
            60 *
            60 *
            1000;

        if (
            durationMs >
            MAX_MUTE_MS
        ) {
            throw new Error(
                "Максимальное время мута — 28 дней."
            );
        }

        body.duration_ms =
            Math.floor(
                durationMs
            );
    }

    console.log(
        "Telegram moderation:",
        {
            action,
            telegramUserId:
                userId,
            duration_ms:
                body.duration_ms,
            reason
        }
    );

    return await telegramRequest(
        "/api/moderation",
        {
            method: "POST",
            body:
                JSON.stringify(
                    body
                )
        }
    );
}

// ============================================================
// IPC - TELEGRAM MODERATION
// ============================================================

ipcMain.handle(
    "telegram-moderation",
    async (
        event,
        data
    ) => {
        try {
            const tgResult = await telegramModeration(
                data
            );

            bumpDataVersion();

            return tgResult;
        }
        catch (error) {
            log.error(
                "Telegram moderation error:",
                error
            );

            throw new Error(
                error.message
            );
        }
    }
);

// ============================================================
// IPC - DISCORD MODERATION
// ============================================================

ipcMain.handle(
    "discord-moderation",
    async (
        event,
        data
    ) => {
        try {
            const {
                action,
                userId,
                duration,
                reason
            } = data || {};

            console.log(
                "Discord moderation:",
                {
                    action,
                    userId,
                    duration,
                    reason
                }
            );

            if (!discordSession) {
                throw new Error(
                    "Discord не авторизован."
                );
            }

            if (!userId) {
                throw new Error(
                    "Не выбран пользователь Discord."
                );
            }

            if (!action) {
                throw new Error(
                    "Не указано действие."
                );
            }

            if (
                !reason ||
                !String(reason).trim()
            ) {
                throw new Error(
                    "Не указана причина."
                );
            }

            let discordDuration =
                null;

            if (action === "mute") {
                if (
                    duration === undefined ||
                    duration === null ||
                    duration === "" ||
                    Number(duration) <= 0
                ) {
                    throw new Error(
                        "Укажите конкретное время мута."
                    );
                }

                const durationMs =
                    Number(
                        duration
                    );

                if (
                    !Number.isFinite(
                        durationMs
                    ) ||
                    durationMs <= 0
                ) {
                    throw new Error(
                        "Неверное время мута."
                    );
                }

                const second =
                    1000;

                const minute =
                    60 *
                    second;

                const hour =
                    60 *
                    minute;

                const day =
                    24 *
                    hour;

                if (
                    durationMs %
                    day === 0
                ) {
                    discordDuration =
                        `${durationMs / day}d`;
                }
                else if (
                    durationMs %
                    hour === 0
                ) {
                    discordDuration =
                        `${durationMs / hour}h`;
                }
                else if (
                    durationMs %
                    minute === 0
                ) {
                    discordDuration =
                        `${durationMs / minute}m`;
                }
                else if (
                    durationMs %
                    second === 0
                ) {
                    discordDuration =
                        `${durationMs / second}s`;
                }
                else {
                    throw new Error(
                        "Неверное время мута."
                    );
                }
            }

            const encodedSession =
                Buffer
                    .from(
                        JSON.stringify(
                            discordSession
                        ),
                        "utf8"
                    )
                    .toString(
                        "base64"
                    );

            const body = {
                action:
                    action,
                targetId:
                    String(
                        userId
                    ),
                reason:
                    String(
                        reason
                    ).trim()
            };

            if (
                action === "mute"
            ) {
                body.duration =
                    discordDuration;
            }

            const response =
                await fetch(
                    `${WORKER_URL}/api/discord/moderation`,
                    {
                        method:
                            "POST",
                        headers: {
                            "Content-Type":
                                "application/json",
                            "Authorization":
                                `Bearer ${encodedSession}`
                        },
                        body:
                            JSON.stringify(
                                body
                            )
                    }
                );

            const text =
                await response.text();

            let result;

            try {
                result =
                    JSON.parse(
                        text
                    );
            }
            catch {
                result = {
                    success:
                        false,
                    error:
                        text ||
                        "Worker вернул некорректный ответ."
                };
            }

            if (
                !response.ok ||
                result.success === false
            ) {
                throw new Error(
                    result.error ||
                    `Discord Worker вернул ошибку ${response.status}.`
                );
            }

            console.log(
                "Discord moderation success:",
                result
            );

            return result;
        }
        catch (error) {
            log.error(
                "Discord moderation error:",
                error
            );

            throw new Error(
                error.message ||
                "Не удалось выполнить действие Discord."
            );
        }
    }
);

// ============================================================
// OPEN EXTERNAL
// ============================================================

ipcMain.handle(
    "open-external",
    async (
        event,
        url
    ) => {
        if (
            typeof url !== "string"
        ) {
            return false;
        }

        await shell.openExternal(
            url
        );

        return true;
    }
);

// ============================================================
// CREATE WINDOW
// ============================================================

function createWindow() {
    if (mainWindow) {
        return;
    }

    mainWindow =
        new BrowserWindow({
            width: 1180,
            height: 780,

            icon: path.join(
                __dirname,
                "assets",
                "icon.ico"
            ),

            minWidth: 900,
            minHeight: 640,
            resizable: true,
            backgroundColor: "#090914",
            autoHideMenuBar: true,

            webPreferences: {
                nodeIntegration: true,
                contextIsolation: false,
                sandbox: false,
                devTools: !app.isPackaged
            },

            show: false
        });

    mainWindow.webContents.on("did-start-loading",()=>{googleReceiver=null});
    mainWindow.loadFile(
        path.join(
            __dirname,
            "index.html"
        )
    );

    // Увеличение интерфейса только при развёрнутом окне.
    function applyWindowState() {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const max = mainWindow.isMaximized() || mainWindow.isFullScreen();
        let factor = 1;
        if (max) {
            const w = screen.getDisplayMatching(mainWindow.getBounds()).size.width;
            factor = w >= 2200 ? 1.3 : w >= 1700 ? 1.15 : 1;
        }
        try { mainWindow.webContents.setZoomFactor(factor); } catch {}
        mainWindow.webContents.send("window-state", { max });
    }

    ["maximize", "unmaximize", "enter-full-screen", "leave-full-screen"].forEach(name => {
        mainWindow.on(name, applyWindowState);
    });
    mainWindow.webContents.on("did-finish-load", applyWindowState);

    // Защита главного окна: только локальный index.html, всё остальное в браузер.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https:\/\//i.test(url)) shell.openExternal(url);
        return { action: "deny" };
    });

    mainWindow.webContents.on("will-navigate", (event, url) => {
        if (!url.startsWith("file://")) {
            event.preventDefault();
            if (/^https:\/\//i.test(url)) shell.openExternal(url);
        }
    });

    mainWindow.once(
        "ready-to-show",
        () => {
            /*
             * ВАЖНО:
             * Если SkyNix запущен Windows —
             * окно НЕ показываем.
             *
             * При обычном запуске —
             * показываем.
             */
            if (
                !startedAtWindowsLogin &&
                !readSettings().startMinimized
            ) {
                mainWindow.show();
            }

            if (discordSession) {
                sendDiscordSession(
                    discordSession
                );
            }
        }
    );

    mainWindow.on(
        "close",
        event => {
            if (!isQuitting && readSettings().closeToTray) {
                event.preventDefault();

                mainWindow.hide();
            }
        }
    );

    mainWindow.on(
        "closed",
        () => {
            closeDirectRoles();mainWindow = null;
        }
    );
}

// ============================================================
// SEND DISCORD SESSION
// ============================================================

function sendDiscordSession(
    session
) {
    if (
        !mainWindow ||
        !session
    ) {
        return;
    }

    try {
        const encoded =
            Buffer
                .from(
                    JSON.stringify(
                        session
                    ),
                    "utf8"
                )
                .toString(
                    "base64"
                );

        mainWindow.webContents.send(
            "discord-session",
            encoded
        );
    }
    catch (error) {
        log.error(
            "Ошибка отправки Discord:",
            error
        );
    }
}

// ============================================================
// SECOND INSTANCE
// ============================================================

app.on(
    "second-instance",
    (
        event,
        commandLine
    ) => {
        showMainWindow();

        const callback =
            getProtocolUrlFromArgs(
                commandLine
            );

        if (callback) {
            handleDiscordCallback(
                callback
            );
        }
    }
);

// ============================================================
// OPEN URL
// ============================================================

app.on(
    "open-url",
    (
        event,
        url
    ) => {
        event.preventDefault();

        handleDiscordCallback(
            url
        );
    }
);

// ============================================================
// MINECRAFT SETUP
// ============================================================

function minecraftSetup() {
    return new Promise(
        (
            resolve,
            reject
        ) => {
            const tempScript =
                path.join(
                    app.getPath("temp"),
                    "SkyNixMinecraftSetup.ps1"
                );

            const tempResult =
                path.join(
                    app.getPath("temp"),
                    "SkyNixMinecraftResult.txt"
                );

            try {
                if (
                    fs.existsSync(
                        tempScript
                    )
                ) {
                    fs.unlinkSync(
                        tempScript
                    );
                }

                if (
                    fs.existsSync(
                        tempResult
                    )
                ) {
                    fs.unlinkSync(
                        tempResult
                    );
                }
            }
            catch (error) {
                log.error(
                    "Ошибка удаления временных файлов:",
                    error
                );
            }

            const psLines = [];

            psLines.push(
                "$hosts = '" +
                HOSTS.replace(
                    /'/g,
                    "''"
                ) +
                "'"
            );

            psLines.push(
                "$ip = '" +
                MINECRAFT_IP.replace(
                    /'/g,
                    "''"
                ) +
                "'"
            );

            psLines.push(
                "$hostName = '" +
                MINECRAFT_HOST.replace(
                    /'/g,
                    "''"
                ) +
                "'"
            );

            psLines.push(
                "$result = '" +
                tempResult.replace(
                    /'/g,
                    "''"
                ) +
                "'"
            );

            psLines.push("");

            psLines.push(
                "try {"
            );

            psLines.push(
                "$content = Get-Content -Path $hosts -ErrorAction SilentlyContinue"
            );

            psLines.push("");

            psLines.push(
                "if ($null -eq $content) {"
            );

            psLines.push(
                "    $content = @()"
            );

            psLines.push(
                "}"
            );

            psLines.push("");

            psLines.push(
                "$newContent = @()"
            );

            psLines.push("");

            psLines.push(
                "foreach ($line in $content) {"
            );

            psLines.push(
                "    if ($line -notmatch (\"\\s\" + [regex]::Escape($hostName) + \"\\s*$\")) {"
            );

            psLines.push(
                "        $newContent += $line"
            );

            psLines.push(
                "    }"
            );

            psLines.push(
                "}"
            );

            psLines.push("");

            psLines.push(
                "$newContent += ($ip + \" \" + $hostName)"
            );

            psLines.push("");

            psLines.push(
                "Set-Content -Path $hosts -Value $newContent -Encoding ASCII"
            );

            psLines.push("");

            psLines.push(
                "\"OK\" | Set-Content -Path $result -Encoding UTF8"
            );

            psLines.push("");

            psLines.push(
                "}"
            );

            psLines.push(
                "catch {"
            );

            psLines.push(
                "(\"ERROR:\" + $_.Exception.Message) | Set-Content -Path $result -Encoding UTF8"
            );

            psLines.push(
                "}"
            );

            const psScript =
                psLines.join(
                    "\r\n"
                );

            try {
                // скрипт передаётся напрямую, на диск не пишется
            }
            catch (error) {
                reject(error);

                return;
            }

            const command =
                "Start-Process powershell.exe " +
                "-Verb RunAs " +
                "-Wait " +
                "-ArgumentList " +
                "'-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','" +
                Buffer.from(psScript, "utf16le").toString("base64") +
                "'";

            const child =
                spawn(
                    "powershell.exe",
                    [
                        "-NoProfile",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-Command",
                        command
                    ],
                    {
                        windowsHide: false
                    }
                );

            let stderr = "";

            child.stderr.on(
                "data",
                data => {
                    stderr +=
                        data.toString();
                }
            );

            child.on(
                "error",
                error => {
                    reject(error);
                }
            );

            child.on(
                "close",
                () => {
                    let attempts = 0;

                    const checkResult =
                        setInterval(
                            () => {
                                attempts++;

                                if (
                                    fs.existsSync(
                                        tempResult
                                    )
                                ) {
                                    clearInterval(
                                        checkResult
                                    );

                                    let result =
                                        "";

                                    try {
                                        result =
                                            fs.readFileSync(
                                                tempResult,
                                                "utf8"
                                            ).trim();
                                    }
                                    catch (error) {
                                        reject(
                                            error
                                        );

                                        return;
                                    }

                                    try {
                                        fs.unlinkSync(
                                            tempScript
                                        );
                                    }
                                    catch {}

                                    try {
                                        fs.unlinkSync(
                                            tempResult
                                        );
                                    }
                                    catch {}

                                    if (
                                        result ===
                                        "OK"
                                    ) {
                                        resolve(
                                            true
                                        );

                                        return;
                                    }

                                    if (
                                        result.startsWith(
                                            "ERROR:"
                                        )
                                    ) {
                                        reject(
                                            new Error(
                                                result.substring(
                                                    6
                                                )
                                            )
                                        );

                                        return;
                                    }

                                    reject(
                                        new Error(
                                            "Не удалось настроить IP Minecraft."
                                        )
                                    );

                                    return;
                                }

                                if (
                                    attempts >=
                                    40
                                ) {
                                    clearInterval(
                                        checkResult
                                    );

                                    try {
                                        fs.unlinkSync(
                                            tempScript
                                        );
                                    }
                                    catch {}

                                    reject(
                                        new Error(
                                            "Окно UAC не было подтверждено или операция была отменена."
                                        )
                                    );
                                }
                            },
                            500
                        );
                }
            );
        }
    );
}

// ============================================================
// IPC - MINECRAFT
// ============================================================

ipcMain.handle(
    "minecraft-setup",
    async () => {
        const hostsPath =
            "C:\\Windows\\System32\\drivers\\etc\\hosts";

        let minecraftLine = "";

        try {
            // Лучший вариант: прямой адрес через DNS, ничего не меняется на компьютере
            if (await domainReady()) {
                stopMinecraftProxy();
                saveMinecraftProxyFlag(false);

                clipboard.writeText(MINECRAFT_DOMAIN);

                return {
                    success: true,
                    direct: true,
                    hostsUpdated: false,
                    address: MINECRAFT_DOMAIN,
                    message:
                        "Прямой адрес готов. Ничего запускать не нужно."
                };
            }

            const plan = await planMinecraft();

            // IP попадает в команду PowerShell с правами администратора: только строгий IPv4
            if (plan.ip) {
                const parts = String(plan.ip).split(".");
                const valid = parts.length === 4 && parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255);

                if (!valid) throw new Error("Получен некорректный IP-адрес сервера. Настройка остановлена.");
            }

            clipboard.writeText(MINECRAFT_TUNNEL_HOST);

            if (!plan.ip) {
                return {
                    success: true,
                    hostsUpdated: false,
                    address: MINECRAFT_TUNNEL_HOST,
                    message: plan.note
                };
            }

            minecraftLine = plan.ip + " play.skynix";

            await new Promise(
                (
                    resolve,
                    reject
                ) => {
                    const ipOnly = minecraftLine.split(" ")[0];

                const psCommand =
                    "$path = '" + hostsPath + "'; " +
                    "$ip = '" + ipOnly + "'; " +
                    "$lines = @(Get-Content -LiteralPath $path); " +
                    "$has = @($lines | Where-Object { $_ -match ('^\\s*' + [regex]::Escape($ip) + '\\s+play\\.skynix\\s*$') }); " +
                    "if ($has.Count -eq 0) { " +
                    "$kept = @($lines | Where-Object { $_ -notmatch '^\\s*\\S+\\s+play\\.skynix\\s*$' }); " +
                    "$kept += ($ip + ' play.skynix'); " +
                    "[System.IO.File]::WriteAllLines($path, [string[]]$kept); " +
                    "}";

                const encodedCommand =
                        Buffer
                            .from(
                                psCommand,
                                "utf16le"
                            )
                            .toString(
                                "base64"
                            );

                    const child =
                        spawn(
                            "powershell.exe",
                            [
                                "-NoProfile",
                                "-ExecutionPolicy",
                                "Bypass",
                                "-Command",
                                "Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','" +
                                encodedCommand +
                                "'"
                            ],
                            {
                                windowsHide: true
                            }
                        );

                    let stderr = "";

                    child.stderr.on(
                        "data",
                        data => {
                            stderr +=
                                data.toString();
                        }
                    );

                    child.on(
                        "error",
                        error => {
                            reject(
                                error
                            );
                        }
                    );

                    child.on(
                        "close",
                        code => {
                            if (
                                code !== 0
                            ) {
                                reject(
                                    new Error(
                                        stderr ||
                                        "Не удалось получить права администратора."
                                    )
                                );

                                return;
                            }

                            resolve();
                        }
                    );
                }
            );

            // На случай, если play.skynix не откроется — адрес туннеля в буфере
            clipboard.writeText(MINECRAFT_TUNNEL_HOST);

            return {
                success:
                    true,
                hostsUpdated:
                    true,

                proxy:
                    Boolean(plan.proxy),

                local:
                    Boolean(plan.local),

                address:
                    MINECRAFT_TUNNEL_HOST,

                message:
                    plan.note ||
                    "IP play.skynix добавлен."
            };
        }
        catch (error) {
            log.error(
                "Minecraft hosts error:",
                error
            );

            throw new Error(
                error.message ||
                "Не удалось добавить IP в hosts."
            );
        }
    }
);

// ============================================================
// WIKI WINDOW (окно внутри приложения)
// ============================================================

function isWikiUrl(url) {
    try {
        return new URL(url).origin === new URL(WIKI_URL).origin;
    }
    catch (error) {
        return false;
    }
}

function openWikiWindow() {
    if (
        wikiWindow &&
        !wikiWindow.isDestroyed()
    ) {
        if (wikiWindow.isMinimized()) {
            wikiWindow.restore();
        }

        wikiWindow.show();
        wikiWindow.focus();

        return;
    }

    wikiWindow = new BrowserWindow({
        width: 1100,
        height: 800,
        minWidth: 600,
        minHeight: 500,
        title: "Wiki SkyNix",
        icon: path.join(
            __dirname,
            "assets",
            "icon.ico"
        ),
        backgroundColor: "#090914",
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true
        }
    });

    wikiWindow.setMenuBarVisibility(false);

    // Ссылки на другие сайты открываем в браузере,
    // а ссылки внутри wiki остаются в этом окне.
    wikiWindow.webContents.setWindowOpenHandler(
        ({ url }) => {
            if (isWikiUrl(url)) {
                wikiWindow.loadURL(url);
            }
            else if (/^https?:\/\//i.test(url)) {
                shell.openExternal(url);
            }

            return {
                action: "deny"
            };
        }
    );

    wikiWindow.webContents.on(
        "will-navigate",
        (event, url) => {
            if (
                !isWikiUrl(url) &&
                !url.startsWith("data:")
            ) {
                event.preventDefault();

                if (/^https?:\/\//i.test(url)) {
                    shell.openExternal(url);
                }
            }
        }
    );

    wikiWindow.webContents.on(
        "did-fail-load",
        (
            event,
            errorCode,
            errorDescription,
            validatedURL,
            isMainFrame
        ) => {
            // -3 = загрузка отменена (например, переход по ссылке)
            if (!isMainFrame || errorCode === -3) return;

            log.error(
                "Wiki не загрузилась:",
                errorDescription
            );

            const html =
                "<body style='background:#090914;color:#fff;" +
                "font-family:sans-serif;display:flex;" +
                "align-items:center;justify-content:center;" +
                "height:100vh;margin:0;text-align:center'>" +
                "<div><h2>Не удалось загрузить Wiki</h2>" +
                "<p>Проверьте подключение к интернету и " +
                "откройте Wiki ещё раз.</p></div></body>";

            wikiWindow.loadURL(
                "data:text/html;charset=utf-8," +
                encodeURIComponent(html)
            );
        }
    );

    wikiWindow.loadURL(WIKI_URL);

    wikiWindow.on(
        "closed",
        () => {
            wikiWindow = null;
        }
    );
}

ipcMain.handle(
    "open-wiki",
    () => {
        openWikiWindow();

        return true;
    }
);

// ============================================================
// IPC - APP VERSION
// ============================================================

ipcMain.handle(
    "app-version",
    () => {
        return APP_VERSION;
    }
);

// ============================================================
// IPC - DISCORD LOGIN
// ============================================================

ipcMain.handle(
    "discord-login",
    async () => {
        discordLogoutRequested =
            false;

        discordLoginPendingUntil = Date.now() + 10 * 60 * 1000;

        discordLoginState = require("crypto").randomBytes(24).toString("base64url");

        await shell.openExternal(
            DISCORD_LOGIN_URL + "?state=" + discordLoginState
        );

        return true;
    }
);

// ============================================================
// IPC - DISCORD SESSION
// ============================================================

ipcMain.handle(
    "discord-session",
    () => {
        if (!discordSession) {
            return null;
        }

        return discordSession;
    }
);

// ============================================================
// IPC - DISCORD LOGOUT
// ============================================================

ipcMain.handle(
    "discord-logout",
    () => {
        discordLogoutRequested =
            true;

        discordSession =
            null;

        closeDirectRoles();deleteDiscordSession();

        if (mainWindow) {
            mainWindow.webContents.send(
                "discord-logout"
            );
        }

        return true;
    }
);

// ============================================================
// AUTO UPDATER
// ============================================================

function installUpdateNow() {
    // Окно SkyNix при закрытии лишь прячется в трей.
    // Без этого флага закрытие блокируется и установка не стартует.
    isQuitting = true;

    setImmediate(
        () => {
            try {
                autoUpdater.quitAndInstall(
                    true,
                    true
                );
            }
            catch (error) {
                log.error(
                    "Ошибка установки обновления:",
                    error
                );
            }
        }
    );
}

async function promptInstallUpdate(version) {
    if (updatePromptShown) return;

    updatePromptShown = true;

    try {
        const options = {
            type: "info",
            title: "SkyNix — обновление",
            message: "Обновление SkyNix " + version + " скачано.",
            detail:
                "Перезапустить приложение и установить его сейчас?\n" +
                "Если выбрать «Позже», обновление установится " +
                "при следующем выходе из SkyNix.",
            buttons: [
                "Перезапустить и установить",
                "Позже"
            ],
            defaultId: 0,
            cancelId: 1,
            noLink: true
        };

        const result =
            mainWindow && mainWindow.isVisible()
                ? await dialog.showMessageBox(mainWindow, options)
                : await dialog.showMessageBox(options);

        if (result.response === 0) {
            installUpdateNow();
        }
        else {
            log.info(
                "Установка обновления отложена."
            );
        }
    }
    catch (error) {
        log.error(
            "Ошибка окна обновления:",
            error
        );
    }
}

function checkForUpdatesSafe() {
    if (updateDownloaded) return;

    try {
        const result =
            autoUpdater.checkForUpdates();

        if (
            result &&
            typeof result.catch === "function"
        ) {
            result.catch(
                error => {
                    log.error(
                        "Ошибка проверки обновлений:",
                        error
                    );
                }
            );
        }
    }
    catch (error) {
        log.error(
            error
        );
    }
}

function setupAutoUpdater() {
    try {
        autoUpdater.logger =
            log;

        autoUpdater.autoDownload =
            true;

        autoUpdater.autoInstallOnAppQuit =
            true;

        let lastLoggedPercent = -10;

        autoUpdater.on(
            "checking-for-update",
            () => {
                log.info(
                    "Проверка обновлений..."
                );
            }
        );

        autoUpdater.on(
            "update-available",
            info => {
                log.info(
                    "Доступно обновление, скачиваю:",
                    info.version
                );
            }
        );

        autoUpdater.on(
            "update-not-available",
            () => {
                log.info(
                    "Обновлений нет."
                );
            }
        );

        autoUpdater.on(
            "download-progress",
            progress => {
                if (
                    progress.percent - lastLoggedPercent >= 10
                ) {
                    lastLoggedPercent =
                        progress.percent;

                    log.info(
                        "Скачивание обновления: " +
                        Math.round(progress.percent) +
                        "%"
                    );
                }
            }
        );

        autoUpdater.on(
            "error",
            error => {
                log.error(
                    "Ошибка автообновления:",
                    error
                );
            }
        );

        autoUpdater.on(
            "update-downloaded",
            info => {
                log.info(
                    "Обновление скачано:",
                    info.version
                );

                updateDownloaded =
                    true;

                promptInstallUpdate(
                    info.version
                );
            }
        );

        if (!app.isPackaged) {
            log.info(
                "Автообновление отключено в режиме разработки."
            );

            return;
        }

        setTimeout(
            checkForUpdatesSafe,
            5000
        );

        // Приложение живёт в трее, поэтому проверяем
        // обновления и во время работы (каждые 30 минут).
        setInterval(
            checkForUpdatesSafe,
            30 * 60 * 1000
        );
    }
    catch (error) {
        log.error(
            "AutoUpdater error:",
            error
        );
    }
}

// ============================================================
// MODERATION NOTICES (уведомления о муте / бане и т.д.)
// ============================================================

const NOTICE_POLL_MS = 120 * 1000;

const NOTICE_TITLES = {
    mute: "Вы были замучены",
    unmute: "С вас снят мут",
    ban: "Вы были забанены",
    unban: "Вы были разбанены"
};

const NOTICE_ACTIONS = {
    mute: "Мут",
    unmute: "Размут",
    ban: "Бан",
    unban: "Разбан"
};

const shownNoticeIds = new Set();
let noticePollingStarted = false;
let noticeErrorLogged = false;

function pluralRu(n, forms) {
    const n10 = n % 10;
    const n100 = n % 100;

    if (n10 === 1 && n100 !== 11) return forms[0];

    if (
        n10 >= 2 &&
        n10 <= 4 &&
        (n100 < 12 || n100 > 14)
    ) {
        return forms[1];
    }

    return forms[2];
}

function formatNoticeDuration(raw) {
    const match =
        String(raw || "").match(/^(\d+)(s|m|h|d)$/i);

    if (!match) return null;

    const value = Number(match[1]);

    const words = {
        s: ["секунда", "секунды", "секунд"],
        m: ["минута", "минуты", "минут"],
        h: ["час", "часа", "часов"],
        d: ["день", "дня", "дней"]
    };

    return (
        value +
        " " +
        pluralRu(
            value,
            words[match[2].toLowerCase()]
        )
    );
}

function buildNoticeView(notice) {
    const action = String(notice.action || "");

    const rows = [
        [
            L("Кем"),
            notice.moderator || L("Модератор")
        ],
        [
            L("Что именно"),
            L(NOTICE_ACTIONS[action] || action)
        ]
    ];

    if (action === "mute") {
        const duration =
            formatNoticeDuration(notice.duration);

        if (duration) {
            rows.push([L("Срок"), currentLang() === "en" ? duration.replace(/^(\d+) (секунд\S*)$/, "$1 s").replace(/^(\d+) (минут\S*)$/, "$1 min").replace(/^(\d+) (час\S*)$/, "$1 h").replace(/^(\d+) (д\S+)$/, "$1 d") : duration]);
        }
    }
    else if (action === "ban") {
        rows.push([L("Срок"), L("Без срока")]);
    }

    rows.push([
        L("Причина"),
        notice.reason || L("Не указана")
    ]);

    return {
        title:
            L(NOTICE_TITLES[action] ||
            "Действие модерации"),
        rows
    };
}

function showNativeNotice(view) {
    if (!notifyAllowed("moderation")) return;

    try {
        if (!Notification.isSupported()) return;

        const options = {
            title: "SkyNix — " + view.title,
            body: view.rows
                .map(row => row[0] + ": " + row[1])
                .join("\n")
        };

        const iconPath = path.join(
            __dirname,
            "assets",
            "icon.ico"
        );

        if (fs.existsSync(iconPath)) {
            options.icon = iconPath;
        }

        options.silent = notifySilent();
        const toast = new Notification(options);

        toast.on(
            "click",
            () => {
                showMainWindow();
            }
        );

        toast.show();
    }
    catch (error) {
        log.error(
            "Ошибка системного уведомления:",
            error
        );
    }
}

function deliverModerationNotice(notice) {
    if (
        !notice ||
        !notice.id
    ) {
        return;
    }

    const id = String(notice.id);

    const view = buildNoticeView(notice);

    if (!shownNoticeIds.has(id)) {
        shownNoticeIds.add(id);

        showNativeNotice(view);
    }

    // Окно в приложении показывает сообщение до тех пор,
    // пока пользователь не нажмёт «Понятно».
    if (
        mainWindow &&
        !mainWindow.isDestroyed() &&
        !mainWindow.webContents.isLoading()
    ) {
        mainWindow.webContents.send(
            "moderation-notice",
            {
                id,
                view
            }
        );
    }
}

function getEncodedDiscordSession() {
    if (!discordSession) return null;

    return Buffer
        .from(
            JSON.stringify(
                discordSession
            ),
            "utf8"
        )
        .toString("base64");
}

let lastDataVersion = null;

function notifyDataChanged() {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
        mainWindow.webContents.send("data-changed");
    }
}

async function bumpDataVersion() {
    if (!discordSession) return;
    try {
        await fetch(`${WORKER_URL}/api/discord/bump`, {
            method: "POST",
            headers: { "Authorization": `Bearer ${getEncodedDiscordSession()}` },
            signal: AbortSignal.timeout(10000)
        });
    } catch {}
}

async function pollModerationNotices() {
    if (
        !discordSession ||
        discordLogoutRequested
    ) {
        return;
    }

    try {
        const response = await fetch(
            `${WORKER_URL}/api/discord/notifications`,
            {
                headers: {
                    "Authorization":
                        `Bearer ${getEncodedDiscordSession()}`
                },
                signal: AbortSignal.timeout(15000)
            }
        );

        if (!response.ok) return;

        const data = await response.json();

        if (
            !data ||
            !Array.isArray(data.notifications)
        ) {
            return;
        }

        for (const notice of data.notifications) {
            deliverModerationNotice(notice);
        }

        // Данные в приложении обновляем только если на сервере что-то менялось
        if (typeof data.ver === "string") {
            if (lastDataVersion !== null && data.ver !== lastDataVersion) {
                notifyDataChanged();
            }
            lastDataVersion = data.ver;
        }
    }
    catch (error) {
        if (!noticeErrorLogged) {
            noticeErrorLogged = true;

            log.warn(
                "Проверка уведомлений модерации не удалась:",
                error && error.message
            );
        }
    }
}

ipcMain.handle(
    "moderation-notice-ack",
    async (
        event,
        ids
    ) => {
        if (
            !Array.isArray(ids) ||
            !discordSession
        ) {
            return false;
        }

        const clean =
            ids
                .map(String)
                .filter(id => /^[\w-]+$/.test(id))
                .slice(0, 50);

        if (!clean.length) return false;

        try {
            const response = await fetch(
                `${WORKER_URL}/api/discord/notifications/ack`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type":
                            "application/json",
                        "Authorization":
                            `Bearer ${getEncodedDiscordSession()}`
                    },
                    body: JSON.stringify({
                        ids: clean
                    }),
                    signal: AbortSignal.timeout(15000)
                }
            );

            return response.ok;
        }
        catch (error) {
            log.warn(
                "Не удалось подтвердить уведомление:",
                error && error.message
            );

            return false;
        }
    }
);

// Лимит бесплатного Cloudflare: 100 000 запросов в сутки на весь аккаунт.
// Поэтому опрос идёт одним циклом: раз в 3 минуты, пока окно в фокусе,
// раз в 10 минут, пока приложение в трее, и не идёт, если ПК простаивает 20+ минут.
let lastPollAt = 0;
let lastSlowPoll = 0;
let pollTimer = null;

const POLL_SCALE = { saver: 2, balanced: 1, instant: 0.3 };

function pollScale() {
    return discordSession?.status==="member" ? POLL_SCALE[readSettings().pollMode] || 1 : discordSession?.status==="recruit" ? 1 : 2;
}

function pollActive() {
    return Boolean(
        mainWindow &&
        !mainWindow.isDestroyed() &&
        mainWindow.isVisible() &&
        !mainWindow.isMinimized() &&
        mainWindow.isFocused()
    );
}

function pollDelay() {
    return Math.max(30 * 1000, (pollActive() ? 3 : 10) * 60 * 1000 * pollScale());
}

// Вышло обновление установленной сборки: один запрос каталога за медленный цикл
const notifiedBuildUpdates = {};

function showBuildToast(title, body) {
    try {
        if (!Notification.isSupported() || !notifyAllowed("builds")) return;

        const options = { title: "SkyNix — " + L(title), body: String(body || "").slice(0, 220), silent: notifySilent() };
        const iconPath = path.join(__dirname, "assets", "icon.ico");

        if (fs.existsSync(iconPath)) options.icon = iconPath;

        const toast = new Notification(options);

        toast.on("click", () => {
            showMainWindow();

            try {
                if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("open-builds");
            } catch {}
        });

        toast.show();
    } catch {}
}

async function pollBuildUpdates() {
    if (!readSettings().notify.builds) return;

    const state = lcReadState();

    if (!Object.keys(state.builds).length) return;

    let list;

    try {
        list = await buildsJson("/api/builds/list");
    }
    catch {
        return;
    }

    for (const info of list.builds || []) {
        const record = state.builds[info.id];

        if (!record) continue;

        if (Date.parse(info.updatedAt) > Date.parse(record.updatedAt) && notifiedBuildUpdates[info.id] !== info.updatedAt) {
            notifiedBuildUpdates[info.id] = info.updatedAt;
            showBuildToast("Обновление сборки", `Вышло обновление сборки «${info.name}» (${info.version}).`);
        }
    }
}

async function pollEverything(force) {
    if (!discordSession || discordLogoutRequested) return;

    try {
        if (!force && powerMonitor.getSystemIdleTime() > 20 * 60) return;
    }
    catch { }

    lastPollAt = Date.now();

    await pollModerationNotices();

    // Новости, съёмки и обновления сборок меняются редко
    const slowEvery = (pollActive() ? 10 : 20) * 60 * 1000 * pollScale();
    const minGap = force ? 2 * 60 * 1000 : slowEvery;

    if (Date.now() - lastSlowPoll >= minGap) {
        lastSlowPoll = Date.now();
        await pollNews();
        await pollShoots();
        await pollBuildUpdates();
    }
}

function schedulePoll() {
    clearTimeout(pollTimer);

    pollTimer = setTimeout(async () => {
        await pollEverything(false);
        schedulePoll();
    }, pollDelay());
}

function setupModerationNotices() {
    if (noticePollingStarted) return;

    noticePollingStarted = true;

    setTimeout(() => pollEverything(true), 8000);

    schedulePoll();

    // Открыли окно: обновляем сразу (не чаще раза в минуту)
    powerMonitor.on("resume",()=>{refreshSystemProxy().catch(()=>{})});
    app.on("browser-window-focus", () => {
        if(Date.now()-lastProxyRefresh>30000)refreshSystemProxy().catch(()=>{});
        if (Date.now() - lastPollAt > 60 * 1000) pollEverything(true);
        schedulePoll();
    });
}

// ============================================================
// PROFILE (профиль, история наказаний, привязка Telegram)
// ============================================================

function requireDiscordSession() {
    if (!discordSession) {
        throw new Error(
            "Не выполнен вход через Discord."
        );
    }
}

ipcMain.handle(
    "profile-get",
    async () => {
        requireDiscordSession();

        const response = await fetch(
            `${WORKER_URL}/api/discord/profile`,
            {
                headers: {
                    "Authorization":
                        `Bearer ${getEncodedDiscordSession()}`
                },
                signal: AbortSignal.timeout(20000)
            }
        );

        let data = null;

        try {
            data = await response.json();
        }
        catch {
            data = null;
        }

        if (
            !response.ok ||
            !data ||
            !data.success
        ) {
            throw new Error(
                (data && data.error) ||
                "Не удалось загрузить профиль."
            );
        }

        return data.profile;
    }
);

function telegramProfileRequest(
    endpoint,
    method
) {
    requireDiscordSession();

    return telegramRequest(
        endpoint,
        {
            method,
            headers: {
                "X-Discord-Session":
                    getEncodedDiscordSession()
            }
        }
    );
}

ipcMain.handle(
    "profile-telegram-status",
    () => telegramProfileRequest(
        "/api/profile/telegram",
        "GET"
    )
);

ipcMain.handle("profile-link-status",()=>telegramProfileRequest("/api/profile/link-status","GET"));
ipcMain.handle(
    "profile-telegram-link-code",
    () => telegramProfileRequest(
        "/api/profile/link-code",
        "POST"
    )
);

ipcMain.handle(
    "profile-telegram-unlink",
    () => telegramProfileRequest(
        "/api/profile/unlink",
        "POST"
    )
);

// Редактор предупреждений (Архонт, Правая рука Создателя, Заместитель)
ipcMain.handle(
    "warnings-get",
    () => telegramProfileRequest(
        "/api/profile/warnings",
        "GET"
    )
);

ipcMain.handle(
    "warnings-save",
    (
        event,
        sections
    ) => {
        requireDiscordSession();

        return telegramRequest(
            "/api/profile/warnings",
            {
                method: "POST",
                headers: {
                    "X-Discord-Session":
                        getEncodedDiscordSession()
                },
                body: JSON.stringify({
                    sections
                })
            }
        ).then(result => {
            bumpDataVersion();
            return result;
        });
    }
);

// Профили участников и списки Telegram (Мл.Модератор и выше)
async function discordApiGet(endpoint) {
    requireDiscordSession();

    const response = await fetch(
        `${WORKER_URL}${endpoint}`,
        {
            headers: {
                "Authorization":
                    `Bearer ${getEncodedDiscordSession()}`
            },
            signal: AbortSignal.timeout(20000)
        }
    );

    let data = null;

    try {
        data = await response.json();
    }
    catch {
        data = null;
    }

    if (
        !response.ok ||
        !data ||
        data.success === false
    ) {
        throw new Error(
            (data && data.error) ||
            "Ошибка запроса."
        );
    }

    return data;
}

ipcMain.handle(
    "members-list",
    async () => (
        await discordApiGet("/api/discord/members")
    ).members
);

ipcMain.handle(
    "member-history",
    async (event, userId) => {
        const id = String(userId || "");

        if (!/^\d{5,25}$/.test(id)) {
            throw new Error("Некорректный ID.");
        }

        return discordApiGet(
            `/api/discord/user-history?userId=${id}`
        );
    }
);

ipcMain.handle(
    "member-warnings",
    (event, discordId) => {
        const id = String(discordId || "");

        if (!/^\d{5,25}$/.test(id)) {
            throw new Error("Некорректный ID.");
        }

        return telegramProfileRequest(
            `/api/profile/user-warnings?discordId=${id}`,
            "GET"
        );
    }
);

ipcMain.handle(
    "telegram-get-banned",
    async () => {
        const data = await telegramRequest(
            "/api/banned",
            { method: "GET" }
        );

        if (!Array.isArray(data.members)) {
            throw new Error("Telegram Worker не вернул чёрный список.");
        }

        return data.members;
    }
);

ipcMain.handle(
    "telegram-resolve",
    async (event, query) => (
        await telegramRequest(
            `/api/resolve?q=${encodeURIComponent(String(query || "").trim())}`,
            { method: "GET" }
        )
    ).id
);

// ============================================================
// APPLICATION WINDOW (форма заявки внутри приложения)
// ============================================================

let applicationWindow = null;

const APPLICATION_HOSTS = [
    "skynix-team.ru",
    "forms.gle",
    "docs.google.com",
    "accounts.google.com"
];

function isApplicationUrl(url) {
    try {
        const parsed = new URL(url);

        return (
            parsed.protocol === "https:" &&
            APPLICATION_HOSTS.includes(parsed.hostname)
        );
    }
    catch {
        return false;
    }
}

function openApplicationWindow(url) {
    if (!isApplicationUrl(url)) {
        throw new Error("Недопустимый адрес формы.");
    }

    if (
        applicationWindow &&
        !applicationWindow.isDestroyed()
    ) {
        if (applicationWindow.isMinimized()) {
            applicationWindow.restore();
        }

        applicationWindow.show();
        applicationWindow.focus();

        return;
    }

    applicationWindow = new BrowserWindow({
        width: 900,
        height: 800,
        minWidth: 600,
        minHeight: 500,
        title: "Заявка в команду SkyNix",
        icon: path.join(
            __dirname,
            "assets",
            "icon.ico"
        ),
        backgroundColor: "#ffffff",
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true
        }
    });

    applicationWindow.setMenuBarVisibility(false);

    // Ссылки вне формы открываем в браузере
    applicationWindow.webContents.setWindowOpenHandler(
        ({ url: target }) => {
            if (isApplicationUrl(target)) {
                applicationWindow.loadURL(target);
            }
            else if (/^https?:\/\//i.test(target)) {
                shell.openExternal(target);
            }

            return {
                action: "deny"
            };
        }
    );

    applicationWindow.webContents.on(
        "will-navigate",
        (event, target) => {
            if (
                !isApplicationUrl(target) &&
                !target.startsWith("data:")
            ) {
                event.preventDefault();

                if (/^https?:\/\//i.test(target)) {
                    shell.openExternal(target);
                }
            }
        }
    );

    applicationWindow.webContents.on(
        "did-fail-load",
        (
            event,
            errorCode,
            errorDescription,
            validatedURL,
            isMainFrame
        ) => {
            if (!isMainFrame || errorCode === -3) return;

            log.error(
                "Форма заявки не загрузилась:",
                errorDescription
            );

            const html =
                "<body style='background:#090914;color:#fff;" +
                "font-family:sans-serif;display:flex;" +
                "align-items:center;justify-content:center;" +
                "height:100vh;margin:0;text-align:center'>" +
                "<div><h2>Не удалось загрузить форму</h2>" +
                "<p>Проверьте подключение к интернету и " +
                "откройте форму ещё раз.</p></div></body>";

            applicationWindow.loadURL(
                "data:text/html;charset=utf-8," +
                encodeURIComponent(html)
            );
        }
    );

    applicationWindow.loadURL(url);

    applicationWindow.on(
        "closed",
        () => {
            applicationWindow = null;
        }
    );
}

ipcMain.handle(
    "open-application",
    (event, url) => {
        openApplicationWindow(String(url || ""));

        return true;
    }
);

// ============================================================
// MINECRAFT: IP туннеля и ник игрока
// ============================================================

// ------------------------------------------------------------
// Короткий адрес play.skynix без платных функций playit:
// приложение слушает 127.0.0.1:25565 и перенаправляет подключения
// на туннель (порт берётся из SRV-записи), а в hosts
// прописывается play.skynix -> 127.0.0.1.
// ------------------------------------------------------------

const MINECRAFT_LOCAL_PORT = 25565;

let minecraftProxy = null;

let tunnelTargetCache = { at: 0, value: null };

let domainReadyCache = { at: 0, value: false };

let srvLastGood = {};

// SRV через DNS-over-HTTPS (на случай, когда системный резолвер Node не отвечает)
async function resolveSrvDoh(name) {
    const providers = [
        "https://cloudflare-dns.com/dns-query?type=SRV&name=",
        "https://dns.google/resolve?type=SRV&name="
    ];

    for (const base of providers) {
        try {
            const response = await fetch(base + encodeURIComponent(name), {
                headers: { accept: "application/dns-json" },
                signal: AbortSignal.timeout(4000)
            });
            const data = await response.json();
            const list = (data.Answer || [])
                .filter(a => a.type === 33 && typeof a.data === "string")
                .map(a => {
                    const parts = a.data.trim().split(/\s+/);
                    return {
                        priority: Number(parts[0]),
                        weight: Number(parts[1]),
                        port: Number(parts[2]),
                        name: String(parts[3] || "").replace(/\.$/, "")
                    };
                })
                .filter(r => r.name && r.port > 0 && r.port < 65536);

            if (list.length) return list;
        }
        catch {
            // пробуем следующий
        }
    }

    return [];
}

// Возвращает { records, via } : системный DNS, затем DoH, затем последний рабочий результат
async function resolveSrvSmart(name) {
    try {
        const records = await Promise.race([
            require("dns").promises.resolveSrv(name),
            new Promise((resolve, reject) => setTimeout(() => reject(new Error("timeout")), 3500))
        ]);

        if (records && records.length) {
            srvLastGood[name] = records;
            return { records, via: "dns" };
        }
    }
    catch {
        // идём дальше
    }

    const doh = await resolveSrvDoh(name);

    if (doh.length) {
        srvLastGood[name] = doh;
        return { records: doh, via: "doh" };
    }

    if (srvLastGood[name]) return { records: srvLastGood[name], via: "cache" };

    return { records: [], via: "none" };
}

// Есть ли у прямого адреса SRV-запись (то есть он уже настроен в DNS)
async function domainReady() {
    if (Date.now() - domainReadyCache.at < 60 * 1000) {
        return domainReadyCache.value;
    }

    let ok = false;

    try {
        const found = await resolveSrvSmart("_minecraft._tcp." + MINECRAFT_DOMAIN);
        ok = found.records.length > 0;
    }
    catch {
        ok = false;
    }

    domainReadyCache = { at: Date.now(), value: ok };

    return ok;
}

async function getTunnelTarget() {
    if (
        tunnelTargetCache.value &&
        Date.now() - tunnelTargetCache.at < 60 * 1000
    ) {
        return tunnelTargetCache.value;
    }

    let value = {
        host: MINECRAFT_TUNNEL_HOST,
        port: 25565,
        via: "none"
    };

    try {
        // Сначала основной адрес (если сервер напрямую), потом старый туннель
        let found = await resolveSrvSmart("_minecraft._tcp." + MINECRAFT_DOMAIN);

        if (!found.records.length) {
            found = await resolveSrvSmart("_minecraft._tcp." + MINECRAFT_TUNNEL_HOST);
        }

        if (found.records.length) {
            value = {
                host: found.records[0].name,
                port: Number(found.records[0].port),
                via: found.via
            };
        }
    }
    catch (error) {
        // Нет SRV: используем обычный адрес и порт 25565
    }

    // Сразу берём IPv4: попытка через IPv6 у части сетей даёт задержки и обрывы
    try {
        const found = await require("dns").promises.lookup(value.host, { family: 4 });

        if (found && found.address) value = Object.assign({}, value, { ip: found.address });
    }
    catch {
        // оставляем имя узла
    }

    tunnelTargetCache = {
        at: Date.now(),
        value
    };

    return value;
}

function startMinecraftProxy() {
    if (minecraftProxy) {
        return Promise.resolve({ ok: true });
    }

    return new Promise(resolve => {
        const server = net.createServer(client => {
            getTunnelTarget()
                .then(target => {
                    // Без этого Windows копит мелкие пакеты Minecraft (алгоритм Нейгла),
                    // и из-за этого пинг прыгает на десятки и сотни миллисекунд
                    client.setNoDelay(true);
                    client.setKeepAlive(true, 30000);

                    const upstream =
                        net.createConnection({
                            host: target.ip || target.host,
                            port: target.port
                        });

                    upstream.setNoDelay(true);
                    upstream.setKeepAlive(true, 30000);

                    // туннель не отвечает: не держим игрока бесконечно
                    upstream.setTimeout(10000, () => {
                        if (upstream.connecting) close();
                    });

                    upstream.on("connect", () => upstream.setTimeout(0));

                    const close = () => {
                        client.destroy();
                        upstream.destroy();
                    };

                    client.on("error", close);
                    upstream.on("error", close);
                    client.on("close", close);
                    upstream.on("close", close);

                    client.pipe(upstream);
                    upstream.pipe(client);
                })
                .catch(() => client.destroy());
        });

        let started = false;

        server.on("error", error => {
            if (!started) {
                resolve({
                    ok: false,
                    reason:
                        (
                            error.code === "EADDRINUSE" ||
                            error.code === "EACCES"
                        )
                            ? "busy"
                            : "error",
                    code: error.code
                });

                return;
            }

            log.warn(
                "Minecraft proxy error:",
                error && error.message
            );

            minecraftProxy = null;
        });

        server.listen(
            MINECRAFT_LOCAL_PORT,
            MINECRAFT_LOOPBACK,
            () => {
                started = true;
                minecraftProxy = server;

                resolve({ ok: true });
            }
        );
    });
}

function stopMinecraftProxy() {
    try {
        if (minecraftProxy) minecraftProxy.close();
    }
    catch {}

    minecraftProxy = null;
}

function minecraftProxyFlagPath() {
    return path.join(
        app.getPath("userData"),
        "minecraft-proxy.json"
    );
}

function saveMinecraftProxyFlag(enabled) {
    try {
        fs.writeFileSync(
            minecraftProxyFlagPath(),
            JSON.stringify({ enabled })
        );
    }
    catch (error) {
        log.warn("Minecraft flag:", error && error.message);
    }
}

// После первой настройки переход запускается вместе с приложением
function startMinecraftProxyIfEnabled() {
    try {
        const flag = JSON.parse(
            fs.readFileSync(minecraftProxyFlagPath(), "utf8")
        );

        if (flag && flag.enabled) {
            // Прямой адрес готов: переход не нужен, порт 25565 остаётся свободным
            domainReady().then(ready => {
                if (!ready) startMinecraftProxy();
            }).catch(() => startMinecraftProxy());
        }
    }
    catch (error) {
        // Настройка ещё не выполнялась
    }
}

async function planMinecraft() {
    const started = await startMinecraftProxy();

    if (started.ok) {
        saveMinecraftProxyFlag(true);

        return {
            ip: MINECRAFT_LOOPBACK,
            proxy: true
        };
    }

    // Порт 25565 уже занят: на компьютере с сервером это нормально —
    // play.skynix -> 127.0.0.1 ведёт прямо на локальный сервер.
    if (started.reason === "busy") {
        return {
            ip: "127.0.0.1",
            proxy: false,
            local: true,
            note:
                "На этом компьютере порт 25565 занят (скорее всего, здесь запущен сервер SkyNix). " +
                "play.skynix теперь ведёт на локальный сервер."
        };
    }

    return {
        ip: null,
        note:
            "Не удалось запустить локальный переход (код ошибки: " +
            (started.code || "неизвестно") +
            "). Заходите по адресу туннеля."
    };
}

async function discordApiPost(endpoint, body) {
    requireDiscordSession();

    const response = await fetch(
        `${WORKER_URL}${endpoint}`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization":
                    `Bearer ${getEncodedDiscordSession()}`
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(20000)
        }
    );

    let data = null;

    try {
        data = await response.json();
    }
    catch {
        data = null;
    }

    if (
        !response.ok ||
        !data ||
        data.success === false
    ) {
        throw new Error(
            (data && data.error) ||
            "Ошибка запроса."
        );
    }

    return data;
}

ipcMain.handle(
    "minecraft-nick-get",
    async () => (
        await discordApiGet("/api/discord/minecraft-nick")
    ).nick
);

ipcMain.handle(
    "minecraft-nick-set",
    async (event, nick) => (
        await discordApiPost(
            "/api/discord/minecraft-nick",
            { nick: String(nick || "") }
        )
    ).nick
);

ipcMain.handle(
    "minecraft-access-get",
    async () => await discordApiGet("/api/discord/minecraft-access")
);

ipcMain.handle(
    "minecraft-access-set",
    async (event, payload) => {
        const body = payload && typeof payload === "object" ? payload : {};

        return await discordApiPost(
            "/api/discord/minecraft-access",
            {
                action: String(body.action || ""),
                nick: String(body.nick || ""),
                hours: Number(body.hours || 0),
                reason: String(body.reason || ""),
                state: String(body.state || ""),
                note: String(body.note || "")
            }
        );
    }
);

// ============================================================
// APP READY
// ============================================================

app.whenReady()
    .then(
        () => {
            // Проверяем автозапуск ДО создания окна
            startedAtWindowsLogin =
                isWindowsAutostart();

            log.info(
                "SkyNix app.whenReady запущен."
            );

            log.info(
                "SkyNix autostart:",
                startedAtWindowsLogin
            );

            initializeUserData();

            // Нужен для системных уведомлений Windows
            // (совпадает с appId из package.json).
            if (process.platform === "win32") {
                app.setAppUserModelId(
                    "work.skynix.app"
                );
            }

            setupWindowsAutostart();

            discordSession =
                loadDiscordSession();

            registerProtocol();

            // Сначала создаём трей
            createTray();

            // Окно создаётся скрытым.
            // При автозапуске оно останется скрытым.
            createWindow();

            setupAutoUpdater();

            setupModerationNotices();

            startMinecraftProxyIfEnabled();

            const initialProtocolUrl =
                getProtocolUrlFromArgs(
                    process.argv
                );

            /*
             * ВАЖНО:
             * Если приложение было запущено
             * Windows, НЕ открываем окно.
             *
             * Если был настоящий skynix:// callback,
             * тогда окно открываем.
             */
            if (
                initialProtocolUrl
            ) {
                showMainWindow();

                handleDiscordCallback(
                    initialProtocolUrl
                );
            }

            app.on(
                "activate",
                () => {
                    if (
                        BrowserWindow
                            .getAllWindows()
                            .length === 0
                    ) {
                        createWindow();
                    }
                    else {
                        showMainWindow();
                    }
                }
            );
        }
    )
    .catch(
        error => {
            log.error(
                "Ошибка запуска SkyNix:",
                error
            );

            dialog.showErrorBox(
                "SkyNix",
                "Ошибка запуска приложения:\n\n" +
                error.message
            );
        }
    );

// ============================================================
// WINDOWS CLOSE
// ============================================================

app.on(
    "window-all-closed",
    () => {
        if (
            process.platform ===
            "darwin"
        ) {
            app.quit();
        }
    }
);

// ============================================================
// BEFORE QUIT
// ============================================================

app.on(
    "before-quit",
    () => {
        isQuitting = true;
    }
);

// ============================================================
// ERROR HANDLERS
// ============================================================

process.on(
    "uncaughtException",
    error => {
        log.error(
            "UNCAUGHT EXCEPTION:",
            error
        );
    }
);

process.on(
    "unhandledRejection",
    error => {
        log.error(
            "UNHANDLED REJECTION:",
            error
        );
    }
);

// ---------------- Статус Minecraft-сервера (Server List Ping) ----------------

function mcVarInt(n) {
    const out = [];
    do {
        let b = n & 0x7f;
        n >>>= 7;
        if (n) b |= 0x80;
        out.push(b);
    } while (n);
    return Buffer.from(out);
}

function mcString(s) {
    const b = Buffer.from(s, "utf8");
    return Buffer.concat([mcVarInt(b.length), b]);
}

function mcMotdText(d) {
    if (!d) return "";
    if (typeof d === "string") return d.replace(/§./g, "");
    let t = (d.text || "").replace(/§./g, "");
    if (Array.isArray(d.extra)) t += d.extra.map(mcMotdText).join("");
    return t;
}

function pingMinecraftOnce(host, port) {
    return new Promise(resolve => {
        const started = Date.now();
        let finished = false;
        let buf = Buffer.alloc(0);

        const done = value => {
            if (finished) return;
            finished = true;
            try { socket.destroy(); } catch {}
            resolve(value);
        };

        const socket = net.connect({ host, port });
        socket.setTimeout(4500, () => done({ error: "timeout" }));
        socket.on("error", err => done({ error: (err && err.code) || "error" }));

        socket.on("connect", () => {
            const hs = Buffer.concat([
                mcVarInt(0x00),
                mcVarInt(765),
                mcString(host),
                Buffer.from([(port >> 8) & 0xff, port & 0xff]),
                mcVarInt(1)
            ]);
            socket.write(Buffer.concat([mcVarInt(hs.length), hs]));
            socket.write(Buffer.from([0x01, 0x00]));
        });

        socket.on("data", chunk => {
            buf = Buffer.concat([buf, chunk]);
            try {
                let pos = 0;
                const readVar = () => {
                    let num = 0, shift = 0, b;
                    do {
                        if (pos >= buf.length) throw new Error("more");
                        b = buf[pos++];
                        num |= (b & 0x7f) << shift;
                        shift += 7;
                    } while (b & 0x80);
                    return num;
                };
                const total = readVar();
                if (buf.length - pos < total) return;
                readVar();
                const jsonLen = readVar();
                if (buf.length - pos < jsonLen) return;
                const data = JSON.parse(buf.slice(pos, pos + jsonLen).toString("utf8"));
                done({
                    online: true,
                    ping: Date.now() - started,
                    version: data.version && data.version.name || "",
                    players: {
                        online: data.players && data.players.online || 0,
                        max: data.players && data.players.max || 0,
                        sample: (data.players && data.players.sample || []).map(p => p.name).slice(0, 12)
                    },
                    motd: mcMotdText(data.description).trim()
                });
            } catch (error) {
                // ждём остаток пакета
            }
        });
    });
}

let minecraftStatusCache = { at: 0, value: null };

ipcMain.handle("minecraft-status", async () => {
    if (minecraftStatusCache.value && Date.now() - minecraftStatusCache.at < 15 * 1000) {
        return minecraftStatusCache.value;
    }

    let value = { online: false, error: "unknown" };

    try {
        const target = await getTunnelTarget();
        const tried = [target.host + ":" + target.port];
        let result = await pingMinecraftOnce(target.ip || target.host, target.port);
        let method = "tunnel";

        // Запасной путь: сервер на этом же компьютере
        if (!result || !result.online) {
            const local = await pingMinecraftOnce("127.0.0.1", 25565);
            tried.push("127.0.0.1:25565");
            if (local && local.online) { result = local; method = "local"; }
        }

        if (result && result.online) {
            value = Object.assign({}, result, { method, dns: target.via, port: target.port });
        }
        else {
            // Различаем: нет записи в DNS, или записи есть, а сервер не отвечает
            const noDns = target.via === "none";
            value = {
                online: false,
                error: noDns ? "nodns" : ((result && result.error) || "unknown"),
                tried,
                dns: target.via,
                port: target.port
            };
        }
    } catch (error) {
        value = { online: false, error: String(error && error.message || error) };
    }

    // Заметка Архонта: сервер выключен / когда включится
    try {
        const access = await discordApiGet("/api/discord/minecraft-access");
        if (access && access.server) value = Object.assign({}, value, { server: access.server });
    } catch {
        // без входа или без связи просто не показываем заметку
    }

    minecraftStatusCache = { at: Date.now(), value };
    return value;
});
ipcMain.handle("settings-get", () => readSettings());

ipcMain.handle("settings-set", (event, patch) => {
    const current = readSettings();
    const p = patch || {};
    const merged = { ...current, notify: { ...current.notify } };

    if(typeof p.directFallback==="boolean"){
        merged.directFallback=p.directFallback;
        if(!p.directFallback&&directRoles){
            const ticket=new URL(directRoles.url).searchParams.get("t");
            closeDirectRoles();
            mainWindow?.webContents.send("roles-direct-event",ticket,"close");
        }
        fallbackUntil.clear();
    }
    if (typeof p.autostart === "boolean") merged.autostart = p.autostart;
    if (typeof p.closeToTray === "boolean") merged.closeToTray = p.closeToTray;
    if (p.lang === "en" || p.lang === "ru") merged.lang = p.lang;
    if (typeof p.startMinimized === "boolean") merged.startMinimized = p.startMinimized;
    if (["nothing", "minimize", "tray"].includes(p.onGameLaunch)) merged.onGameLaunch = p.onGameLaunch;
    if (["saver", "balanced", "instant"].includes(p.pollMode)) merged.pollMode = p.pollMode;

    if (p.notify && typeof p.notify === "object") {
        for (const key of Object.keys(NOTIFY_DEFAULT)) {
            if (typeof p.notify[key] === "boolean") merged.notify[key] = p.notify[key];
        }
    }

    writeSettings(merged);

    if (merged.lang !== current.lang && tray && buildTrayMenu) {
        try { buildTrayMenu(); } catch {}
    }

    if (process.platform === "win32") {
        try {
            app.setLoginItemSettings({
                openAtLogin: merged.autostart,
                openAsHidden: true,
                args: ["--autostart"]
            });
        } catch {}
    }

    // Режим опроса изменился: пересоздаём расписание
    if (merged.pollMode !== current.pollMode) {
        try { schedulePoll(); } catch {}
    }

    return merged;
});

// Журнал действий модераторов (Discord + Telegram) и ответы по заявкам
ipcMain.handle("modlog-get", async () => {
    requireDiscordSession();

    const [discord, telegram] = await Promise.allSettled([
        discordApiGet("/api/discord/modlog"),
        telegramProfileRequest("/api/profile/modlog", "GET")
    ]);

    const items = [];
    const errors = [];

    if (discord.status === "fulfilled") {
        items.push(...(discord.value.items || []));
    } else {
        errors.push("Discord: " + (discord.reason && discord.reason.message || "ошибка"));
    }

    if (telegram.status === "fulfilled") {
        items.push(...(telegram.value.items || []));
    } else {
        errors.push("Telegram: " + (telegram.reason && telegram.reason.message || "ошибка"));
    }

    items.sort((a, b) => (b.at || 0) - (a.at || 0));

    return { items, errors };
});

async function fetchNewsItems() {
    requireDiscordSession();

    const [discord, telegram] = await Promise.allSettled([
        discordApiGet("/api/discord/news"),
        telegramProfileRequest("/api/profile/news", "GET")
    ]);

    const items = [];

    if (discord.status === "fulfilled") items.push(...(discord.value.items || []));
    if (telegram.status === "fulfilled") items.push(...(telegram.value.items || []));

    items.sort((x, y) => (y.at || 0) - (x.at || 0));

    return items.slice(0, 40);
}

ipcMain.handle("news-get", async () => ({ items: await fetchNewsItems() }));

// ---- Съёмки и «Написать в новости» ----
function tgPost(endpoint, payload) {
    requireDiscordSession();

    return telegramRequest(endpoint, {
        method: "POST",
        body: JSON.stringify(payload || {})
    });
}


// ============================================================
// СБОРКИ (Участник SkyNix и выше; управляет только Архонт)
// Список хранится в Workers KV. Файлы лежат в Cloudflare R2 (загрузка частями, до 1 ГБ, по желанию) либо берутся по ссылке
// с Google Диска, Яндекс Диска или MEGA. Доступ проверяет skynix-builds Worker.
// ============================================================

const BUILDS_WORKER_URL = "https://builds.skynix.workers.dev";
const BUILD_ID_RE = /^[a-z0-9-]{4,40}$/;
const BUILD_LOADERS = ["Forge", "NeoForge", "Fabric", "Quilt", "Vanilla"];
const MAX_BUILD_BYTES = 1024 * 1024 * 1024;
const bdCrypto = require("crypto");
const bdHttps = require("https");
const { Readable: bdReadable, Transform: bdTransform } = require("stream");
const { pipeline: bdPipeline } = require("stream/promises");

const buildDownloads = new Map();
let pickedBuildFile = null;

const PROVIDER_LABELS = {
    gdrive: "Google Диск",
    yandex: "Яндекс Диск",
    mega: "MEGA"
};

function buildsHeaders(extra) {
    requireDiscordSession();

    return {
        "Authorization": `Bearer ${getEncodedDiscordSession()}`,
        ...(extra || {})
    };
}

function isBuildsArchon() {
    return Boolean(
        discordSession &&
        discordSession.status === "member" &&
        discordSession.role === "Архонт"
    );
}

// Понятный текст вместо технических ошибок сети
function friendlyNetworkError(error) {
    const code = (error && (error.code || (error.cause && error.cause.code))) || "";
    const text = String((error && error.message) || "");

    if (
        ["ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(code) ||
        /fetch failed|socket hang up|ECONNRESET|net::ERR_|aborted|timed out/i.test(text)
    ) {
        return new Error("Соединение прервалось. Проверьте интернет и попробуйте ещё раз.");
    }

    return error;
}

async function buildsJson(endpoint, options) {
    const opts = options || {};

    let response;

    try {
        response = await fetch(BUILDS_WORKER_URL + endpoint, {
            method: opts.method || "GET",
            headers: buildsHeaders(opts.headers),
            body: opts.body,
            signal: opts.signal || AbortSignal.timeout(30000)
        });
    }
    catch (error) {
        throw friendlyNetworkError(error);
    }

    let data = null;

    try {
        data = await response.json();
    }
    catch {
        data = null;
    }

    if (!response.ok || !data || data.success === false) {
        throw new Error((data && data.error) || `Ошибка сервера сборок (${response.status}).`);
    }

    return data;
}

function sendBuildsProgress(payload) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("builds-progress", payload);
    }
}

function safeBuildFileName(text) {
    const clean = String(text)
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
        .replace(/\s+/g, "-")
        .replace(/\.+$/, "")
        .slice(0, 80);

    return clean || "build";
}

function uniqueBuildPath(dir, base) {
    const ext = path.extname(base);
    const stem = path.basename(base, ext);

    let candidate = path.join(dir, base);
    let n = 1;

    while (fs.existsSync(candidate) || fs.existsSync(candidate + ".part")) {
        candidate = path.join(dir, `${stem} (${n})${ext}`);
        n += 1;
    }

    return candidate;
}

// Имена модов из папки mods внутри .zip (читаем только оглавление архива)
function listZipMods(file) {
    try {
        const fd = fs.openSync(file, "r");

        try {
            const size = fs.fstatSync(fd).size;
            const tailLength = Math.min(size, 65557);
            const tail = Buffer.alloc(tailLength);

            fs.readSync(fd, tail, 0, tailLength, size - tailLength);

            let eocd = -1;

            for (let i = tailLength - 22; i >= 0; i--) {
                if (tail.readUInt32LE(i) === 0x06054b50) {
                    eocd = i;
                    break;
                }
            }

            if (eocd < 0) return [];

            const cdSize = tail.readUInt32LE(eocd + 12);
            const cdOffset = tail.readUInt32LE(eocd + 16);

            if (cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF || cdSize > 32 * 1024 * 1024) return [];

            const cd = Buffer.alloc(cdSize);

            fs.readSync(fd, cd, 0, cdSize, cdOffset);

            const mods = [];
            let pos = 0;

            while (pos + 46 <= cdSize && cd.readUInt32LE(pos) === 0x02014b50) {
                const nameLength = cd.readUInt16LE(pos + 28);
                const extraLength = cd.readUInt16LE(pos + 30);
                const commentLength = cd.readUInt16LE(pos + 32);
                const name = cd.slice(pos + 46, pos + 46 + nameLength).toString("utf8");

                pos += 46 + nameLength + extraLength + commentLength;

                const match = name.replace(/\\/g, "/").match(/(?:^|\/)mods\/([^/]+)\.jar$/i);

                if (match) mods.push(match[1]);
            }

            return Array.from(new Set(mods))
                .sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }))
                .slice(0, 400);
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch {
        return [];
    }
}

function sanitizeBuildMeta(raw) {
    const meta = raw || {};
    const text = (value, max) => String(value == null ? "" : value).trim().slice(0, max);

    const clean = {
        name: text(meta.name, 80),
        description: text(meta.description, 600),
        mc: text(meta.mc, 16),
        loader: text(meta.loader, 16),
        version: text(meta.version, 32),
        mods: Array.isArray(meta.mods)
            ? Array.from(new Set(meta.mods.map(item => text(item, 80)).filter(Boolean))).slice(0, 400)
            : []
    };

    if (!clean.name) throw new Error("Укажите название.");
    if (!/^[0-9A-Za-z.+\- ]{1,16}$/.test(clean.mc)) throw new Error("Укажите версию Minecraft, например 1.20.1.");
    if (!BUILD_LOADERS.includes(clean.loader)) throw new Error("Неизвестный загрузчик.");
    if (!clean.version) throw new Error("Укажите версию сборки.");

    return clean;
}

function hashFile(file) {
    return new Promise((resolve, reject) => {
        const hash = bdCrypto.createHash("sha256");
        const stream = fs.createReadStream(file);

        stream.on("data", chunk => hash.update(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(hash.digest("hex")));
    });
}

function looksLikeZip(file) {
    try {
        const fd = fs.openSync(file, "r");

        try {
            const head = Buffer.alloc(4);

            fs.readSync(fd, head, 0, 4, 0);

            return head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5) && (head[3] === 4 || head[3] === 6);
        }
        finally {
            fs.closeSync(fd);
        }
    }
    catch {
        return false;
    }
}

/* ---------------- загрузка файла на сервер частями ---------------- */

function readBuildChunk(fd, offset, length) {
    const buffer = Buffer.allocUnsafe(length);
    let filled = 0;

    while (filled < length) {
        const read = fs.readSync(fd, buffer, filled, length - filled, offset + filled);

        if (read <= 0) throw new Error("Файл изменился во время загрузки. Выберите его заново.");

        filled += read;
    }

    return buffer;
}

function putBuildPart(endpoint, buffer, onBytes) {
    return new Promise((resolve, reject) => {
        const url = new URL(BUILDS_WORKER_URL + endpoint);

        let status = 0;
        let settled = false;

        const finish = (fn, value) => {
            if (!settled) {
                settled = true;
                fn(value);
            }
        };

        const request = bdHttps.request(
            {
                method: "PUT",
                hostname: url.hostname,
                port: url.port || undefined,
                path: url.pathname + url.search,
                headers: buildsHeaders({
                    "Content-Type": "application/octet-stream",
                    "Content-Length": buffer.length
                })
            },
            response => {
                status = response.statusCode;

                let text = "";

                response.setEncoding("utf8");
                response.on("data", chunk => { text += chunk; });
                response.on("error", error => finish(reject, error));
                response.on("end", () => {
                    let data = null;

                    try {
                        data = JSON.parse(text);
                    }
                    catch {
                        data = null;
                    }

                    finish(resolve, { status, data });
                });
            }
        );

        request.setTimeout(5 * 60 * 1000, () => {
            request.destroy(Object.assign(new Error("Сервер слишком долго отвечает."), { code: "ETIMEDOUT" }));
        });

        // Если сервер уже ответил (например, отказал) и закрыл соединение, покажем его ответ
        request.on("error", error => {
            if (status) finish(resolve, { status, data: null });
            else finish(reject, error);
        });

        const SLICE = 1024 * 1024;
        let position = 0;

        const writeMore = () => {
            while (position < buffer.length) {
                const end = Math.min(position + SLICE, buffer.length);
                const ok = request.write(buffer.subarray(position, end));

                onBytes(end - position);
                position = end;

                if (!ok) {
                    request.once("drain", writeMore);
                    return;
                }
            }

            request.end();
        };

        writeMore();
    });
}

async function uploadBuildFile(file, existingId, sha256, meta) {
    const start = await buildsJson("/api/builds/upload-start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: existingId || undefined, size: file.size })
    });

    const partSize = Number(start.partSize) || 32 * 1024 * 1024;
    const total = Math.max(1, Math.ceil(file.size / partSize));
    const parts = [];

    let uploaded = 0;
    let lastReport = 0;

    const report = (bytes, force) => {
        if (force || Date.now() - lastReport > 120) {
            lastReport = Date.now();
            sendBuildsProgress({ id: "__save", phase: "upload", received: bytes, total: file.size });
        }
    };

    const abort = async () => {
        try {
            await buildsJson("/api/builds/upload-abort", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: start.id, uploadId: start.uploadId })
            });
        }
        catch { }
    };

    const fd = fs.openSync(file.path, "r");

    try {
        for (let number = 1; number <= total; number++) {
            const offset = (number - 1) * partSize;
            const length = Math.min(partSize, file.size - offset);
            const buffer = readBuildChunk(fd, offset, length);

            let attempt = 0;
            let result = null;

            while (true) {
                attempt += 1;

                let sent = 0;

                try {
                    result = await putBuildPart(
                        `/api/builds/upload-part?id=${encodeURIComponent(start.id)}&uploadId=${encodeURIComponent(start.uploadId)}&part=${number}`,
                        buffer,
                        bytes => {
                            sent += bytes;
                            report(uploaded + sent, false);
                        }
                    );

                    if (result.status < 500 || attempt >= 3) break;
                }
                catch (error) {
                    if (attempt >= 3) throw friendlyNetworkError(error);
                }

                await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
            }

            if (result.status !== 200 || !result.data || result.data.success === false) {
                throw new Error((result.data && result.data.error) || `Сервер вернул ошибку (${result.status}).`);
            }

            parts.push({ partNumber: result.data.partNumber, etag: result.data.etag });

            uploaded += length;
            report(uploaded, true);
        }

        const finished = await buildsJson("/api/builds/upload-finish", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: start.id, uploadId: start.uploadId, parts, meta, sha256 }),
            signal: AbortSignal.timeout(120000)
        });

        return finished.build;
    }
    catch (error) {
        await abort();
        throw error;
    }
    finally {
        fs.closeSync(fd);
    }
}

/* ---------------- ссылки: Google Диск, Яндекс Диск, MEGA ---------------- */

// Из обычной ссылки «Поделиться» делаем прямую загрузку: страница диска не открывается
function parseBuildLink(raw) {
    let url;

    try {
        url = new URL(String(raw || "").trim());
    }
    catch {
        throw new Error("Некорректная ссылка.");
    }

    if (url.protocol !== "https:") throw new Error("Ссылка должна начинаться с https://");

    const host = url.hostname.toLowerCase();

    if (/^(drive|docs)\.google\.com$|^drive\.usercontent\.google\.com$/.test(host)) {
        if (/\/folders\//.test(url.pathname)) {
            throw new Error("Это ссылка на папку Google Диска. Нужна ссылка на один файл (.zip).");
        }

        const match = url.pathname.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/);
        const id = (match && match[1]) || url.searchParams.get("id") || "";

        if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) {
            throw new Error("Не нашёл ID файла в ссылке Google Диска. Скопируйте ссылку через «Поделиться».");
        }

        return {
            provider: "gdrive",
            label: PROVIDER_LABELS.gdrive,
            id,
            url: `https://drive.google.com/file/d/${id}/view`
        };
    }

    if (/^(disk\.yandex\.(ru|com|kz|by|ua|uz)|yadi\.sk)$/.test(host)) {
        if (!/^\/(d|i)\//.test(url.pathname)) {
            throw new Error("Ссылка Яндекс Диска должна быть вида disk.yandex.ru/d/… (кнопка «Поделиться»).");
        }

        return {
            provider: "yandex",
            label: PROVIDER_LABELS.yandex,
            url: url.origin + url.pathname
        };
    }

    if (/^(www\.)?(mega\.nz|mega\.io|mega\.co\.nz)$/.test(host)) {
        if (/^\/(folder|#F)/.test(url.pathname + url.hash)) {
            throw new Error("Это ссылка на папку MEGA. Нужна ссылка на один файл (.zip).");
        }

        if (!url.hash || url.hash.length < 8) {
            throw new Error("В ссылке MEGA нет ключа (часть после #). Получите ссылку вместе с ключом.");
        }

        return {
            provider: "mega",
            label: PROVIDER_LABELS.mega,
            url: url.toString()
        };
    }

    throw new Error("Поддерживаются ссылки Google Диска, Яндекс Диска и MEGA.");
}

function hostAllowed(urlText, suffixes) {
    try {
        const url = new URL(urlText);

        return url.protocol === "https:" &&
            suffixes.some(suffix => url.hostname === suffix || url.hostname.endsWith("." + suffix));
    }
    catch {
        return false;
    }
}

function fileNameFromDisposition(value) {
    const text = String(value || "");
    const star = text.match(/filename\*=UTF-8''([^;]+)/i);

    if (star) {
        try {
            return decodeURIComponent(star[1]);
        }
        catch { }
    }

    const plain = text.match(/filename="?([^";]+)"?/i);

    return plain ? plain[1] : "";
}

function linkSourceFromResponse(response) {
    const stream = bdReadable.fromWeb(response.body);

    return {
        stream,
        size: Number(response.headers.get("content-length")) || 0,
        name: fileNameFromDisposition(response.headers.get("content-disposition")),
        close: () => stream.destroy()
    };
}

async function openGoogleDrive(info, signal) {
    const allowed = ["google.com", "googleusercontent.com"];

    let url = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(info.id)}&export=download&confirm=t`;

    for (let step = 0; step < 3; step++) {
        const response = await fetch(url, {
            signal,
            redirect: "follow",
            headers: { "User-Agent": "Mozilla/5.0 SkyNix" }
        });

        if (!hostAllowed(response.url || url, allowed)) {
            throw new Error("Google Диск перенаправил на неизвестный адрес. Загрузка остановлена.");
        }

        if (response.status === 404) throw new Error("Файл не найден на Google Диске.");

        if (response.status === 401 || response.status === 403) {
            throw new Error("Нет доступа к файлу на Google Диске. Откройте доступ «Все, у кого есть ссылка».");
        }

        if (!response.ok) throw new Error(`Google Диск ответил ошибкой ${response.status}.`);

        const type = String(response.headers.get("content-type") || "").toLowerCase();

        if (!type.includes("text/html")) return linkSourceFromResponse(response);

        // Для больших файлов Google показывает страницу подтверждения: отправляем её форму сами
        const html = await response.text();

        if (/quota exceeded|too many users|exceeded the maximum/i.test(html)) {
            throw new Error("Google ограничил скачивание этого файла: слишком много загрузок за сутки. Попробуйте позже.");
        }

        const form = html.match(/<form[^>]*action="([^"]+)"/i);

        if (!form) {
            throw new Error("Google Диск не отдал файл. Проверьте, что доступ открыт «Всем, у кого есть ссылка».");
        }

        const params = new URLSearchParams();

        for (const tag of html.matchAll(/<input[^>]*>/gi)) {
            const text = tag[0];

            if (!/type=["']hidden["']/i.test(text)) continue;

            const name = (text.match(/name=["']([^"']+)["']/i) || [])[1];
            const value = (text.match(/value=["']([^"']*)["']/i) || [])[1];

            if (name) params.set(name, value === undefined ? "" : value);
        }

        const action = new URL(form[1].replace(/&amp;/g, "&"), response.url || url).toString();

        url = action + (action.includes("?") ? "&" : "?") + params.toString();

        if (!hostAllowed(url, allowed)) {
            throw new Error("Google Диск перенаправил на неизвестный адрес. Загрузка остановлена.");
        }
    }

    throw new Error("Не удалось получить файл с Google Диска.");
}

async function openYandexDisk(info, signal) {
    const allowed = ["yandex.ru", "yandex.net", "yandex.com", "yandex.kz", "yandex.by", "yadi.sk"];

    const api = "https://cloud-api.yandex.net/v1/disk/public/resources/download?public_key=" + encodeURIComponent(info.url);

    const meta = await fetch(api, { signal, headers: { "User-Agent": "SkyNix" } });

    if (meta.status === 404) throw new Error("Файл не найден на Яндекс Диске или ссылка закрыта.");
    if (meta.status === 429) throw new Error("Яндекс Диск временно ограничил скачивание. Попробуйте позже.");
    if (!meta.ok) throw new Error(`Яндекс Диск ответил ошибкой ${meta.status}.`);

    const data = await meta.json().catch(() => null);
    const href = data && data.href;

    if (!href || !hostAllowed(href, allowed)) throw new Error("Яндекс Диск не вернул ссылку на скачивание.");

    const response = await fetch(href, { signal, redirect: "follow", headers: { "User-Agent": "SkyNix" } });

    if (!hostAllowed(response.url || href, allowed)) {
        throw new Error("Яндекс Диск перенаправил на неизвестный адрес. Загрузка остановлена.");
    }

    if (!response.ok) throw new Error(`Яндекс Диск ответил ошибкой ${response.status}.`);

    return linkSourceFromResponse(response);
}

async function openMega(info, probeOnly) {
    let MegaFile;

    try {
        ({ File: MegaFile } = require("megajs"));
    }
    catch {
        throw new Error("Для ссылок MEGA нужен пакет megajs. Выполните в папке приложения: npm install megajs, затем соберите приложение заново.");
    }

    const file = MegaFile.fromURL(info.url);

    await Promise.race([
        file.loadAttributes(),
        new Promise((resolve, reject) => setTimeout(() => reject(new Error("MEGA не ответил. Проверьте ссылку.")), 60000))
    ]);

    if (file.directory) throw new Error("Это ссылка на папку MEGA. Нужна ссылка на один .zip файл.");

    const size = Number(file.size) || 0;
    const name = file.name || "";

    if (probeOnly) {
        return { stream: null, size, name, close() { } };
    }

    const stream = file.download({maxConnections:2});

    return { stream, size, name, close: () => stream.destroy() };
}

async function openLinkStream(info, signal, probeOnly) {
    if (info.provider === "gdrive") return openGoogleDrive(info, signal);
    if (info.provider === "yandex") return openYandexDisk(info, signal);

    return openMega(info, probeOnly);
}

/* ---------------- обработчики ---------------- */

// ---- Общая защита окон ----
app.on("web-contents-created", (event, contents) => {
    contents.on("will-attach-webview", e => e.preventDefault());
});

app.whenReady().then(() => {
    const allowed = new Set(["notifications", "clipboard-sanitized-write"]);
    const ses = require("electron").session.defaultSession;

    ses.setPermissionRequestHandler((contents, permission, callback) => callback(allowed.has(permission)));
    ses.setPermissionCheckHandler((contents, permission) => allowed.has(permission));
});

ipcMain.handle("builds-list", async () => {
    const data = await buildsJson("/api/builds/list");

    return { builds: data.builds || [], canUpload: data.canUpload !== false };
});

/* ---------------- общее скачивание сборки (для .zip в «Загрузки» и для установки в лаунчер) ---------------- */

// Открывает источник: файл из R2 через воркер или ссылку на Google Диск, Яндекс Диск, MEGA
async function openBuildSource(id, info, controller) {
    if (info.source === "link") {
        const linkData = await buildsJson(`/api/builds/link?id=${encodeURIComponent(id)}`);

        return openLinkStream(parseBuildLink(linkData.url), controller.signal, false);
    }

    const response = await fetch(
        `${BUILDS_WORKER_URL}/api/builds/download?id=${encodeURIComponent(id)}`,
        { headers: buildsHeaders(), signal: controller.signal }
    );

    if (!response.ok || !response.body) {
        let message = `Не удалось скачать (${response.status}).`;

        try {
            const data = await response.json();
            if (data && data.error) message = data.error;
        }
        catch { }

        throw new Error(message);
    }

    const stream = bdReadable.fromWeb(response.body);

    return {
        stream,
        size: Number(response.headers.get("content-length")) || 0,
        close: () => stream.destroy()
    };
}

// Записывает источник в файл с прогрессом и проверками (это .zip, совпала контрольная сумма)
async function saveBuildSource(source, temp, info, id, controller) {
    const onAbort = () => source.close();

    controller.signal.addEventListener("abort", onAbort);

    const total = source.size || info.size || 0;
    const hash = bdCrypto.createHash("sha256");

    let received = 0;
    let last = 0;

    const counter = new bdTransform({
        transform(chunk, encoding, callback) {
            hash.update(chunk);
            received += chunk.length;

            if (Date.now() - last > 120) {
                last = Date.now();
                sendBuildsProgress({ id, phase: "download", received, total });
            }

            callback(null, chunk);
        }
    });

    try {
        await bdPipeline(source.stream, counter, fs.createWriteStream(temp));
    }
    finally {
        controller.signal.removeEventListener("abort", onAbort);
    }

    sendBuildsProgress({ id, phase: "download", received, total: total || received });

    if (source.size && received!==source.size) throw Error("Загрузка прервана, размер файла не совпадает.");
    if (!looksLikeZip(temp)) {
        throw new Error("Скачался не архив. Проверьте ссылку: доступ к файлу должен быть открыт, а файл должен быть .zip.");
    }

    if (info.sha256 && hash.digest("hex") !== info.sha256) {
        throw new Error("Файл скачался с ошибкой: контрольная сумма не совпала. Попробуйте ещё раз.");
    }

    return received;
}

ipcMain.handle("builds-download", async (event, id) => {
    if (!BUILD_ID_RE.test(String(id))) throw new Error("Некорректная сборка.");
    if (buildDownloads.has(id)) throw new Error("Эта сборка уже скачивается.");

    const list = await buildsJson("/api/builds/list");
    const info = (list.builds || []).find(item => item.id === id);

    if (!info) throw new Error("Эта сборка больше недоступна.");

    const controller = new AbortController();

    buildDownloads.set(id, controller);

    const dir = app.getPath("downloads");
    const target = uniqueBuildPath(dir, safeBuildFileName(`${info.name}-${info.version}`) + ".zip");
    const temp = target + ".part";

    let received = 0;

    try {
        for(let attempt=0;;attempt++){
            try{
                const source=await openBuildSource(id,info,controller);
                received=await saveBuildSource(source,temp,info,id,controller);
                break;
            }catch(e){
                if(controller.signal.aborted||attempt>=2||!/ECONN|ETIMEDOUT|network|fetch failed|interrupted|terminated|socket|ERR_|прерва|premature close/i.test(e.message+" "+e.code))throw e;
                await refreshSystemProxy();
                await new Promise(resolve=>setTimeout(resolve,900*(attempt+1)));
            }
        }

        fs.renameSync(temp, target);
    }
    catch (error) {
        try { fs.unlinkSync(temp); } catch { }

        if (controller.signal.aborted || (error && error.name === "AbortError")) {
            throw new Error("Скачивание отменено.");
        }

        throw friendlyNetworkError(error);
    }
    finally {
        buildDownloads.delete(id);
    }

    try {
        const notification = new Notification({
            title: "Сборка скачана",
            body: `${info.name} сохранена в «Загрузки». Нажмите, чтобы открыть папку.`
        });

        notification.on("click", () => shell.showItemInFolder(target));
        notification.show();
    }
    catch { }

    return { path: target, name: path.basename(target), size: received };
});

ipcMain.handle("builds-cancel", (event, id) => {
    const controller = buildDownloads.get(id);

    if (controller) controller.abort();

    return true;
});

ipcMain.handle("builds-open-folder", (event, file) => {
    const resolved = path.resolve(String(file || ""));
    const downloads = path.resolve(app.getPath("downloads"));

    if (!resolved.startsWith(downloads + path.sep) || !fs.existsSync(resolved)) {
        throw new Error("Файл не найден. Возможно, его переместили или удалили.");
    }

    shell.showItemInFolder(resolved);

    return true;
});

ipcMain.handle("builds-pick-zip", async () => {
    if (!isBuildsArchon()) throw new Error("Доступно только Архонту.");

    const result = await dialog.showOpenDialog(mainWindow, {
        title: "Выберите .zip сборки",
        properties: ["openFile"],
        filters: [{ name: "ZIP", extensions: ["zip"] }]
    });

    if (result.canceled || !result.filePaths[0]) return null;

    const file = result.filePaths[0];
    const stat = fs.statSync(file);

    if (stat.size > MAX_BUILD_BYTES) {
        throw new Error("Файл больше 1 ГБ. Для больших сборок используйте ссылку на диск.");
    }

    pickedBuildFile = { path: file, size: stat.size };

    return { name: path.basename(file), size: stat.size, mods: listZipMods(file) };
});

// Проверка ссылки до сохранения: определяем сервис и размер
ipcMain.handle("builds-resolve-link", async (event, link) => {
    if (!isBuildsArchon()) throw new Error("Доступно только Архонту.");

    const info = parseBuildLink(link);
    const probe = await openLinkStream(info, AbortSignal.timeout(90000), true);

    const result = { provider: info.provider, label: info.label, size: probe.size || 0, name: probe.name || "" };

    probe.close();

    return result;
});

ipcMain.handle("builds-save", async (event, payload) => {
    if (!isBuildsArchon()) throw new Error("Доступно только Архонту.");

    const data = payload || {};
    const id = data.id ? String(data.id) : null;

    if (id && !BUILD_ID_RE.test(id)) throw new Error("Некорректная сборка.");

    const meta = sanitizeBuildMeta(data.meta);

    // Сборка по ссылке
    if (data.mode === "link") {
        const info = parseBuildLink(data.link);
        const probe = await openLinkStream(info, AbortSignal.timeout(90000), true);
        const size = probe.size || 0;

        probe.close();

        const result = await buildsJson("/api/builds/link", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id, meta, link: { url: info.url }, size, patch:data.patch })
        });

        pickedBuildFile = null;

        return result.build;
    }

    // Только описание, без замены файла
    if (!data.useFile) {
        if (!id) throw new Error("Выберите .zip файл сборки.");

        const result = await buildsJson("/api/builds/meta", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id, meta })
        });

        return result.build;
    }

    if (!pickedBuildFile || !fs.existsSync(pickedBuildFile.path)) {
        throw new Error("Файл не выбран или был перемещён. Выберите его заново.");
    }

    const file = pickedBuildFile;

    sendBuildsProgress({ id: "__save", phase: "hash" });

    const sha256 = await hashFile(file.path);

    const build = await uploadBuildFile(file, id, sha256, meta);

    pickedBuildFile = null;

    return build;
});

ipcMain.handle("builds-delete", async (event, id) => {
    if (!isBuildsArchon()) throw new Error("Доступно только Архонту.");
    if (!BUILD_ID_RE.test(String(id))) throw new Error("Некорректная сборка.");

    await buildsJson(`/api/builds?id=${encodeURIComponent(id)}`, { method: "DELETE" });

    return true;
});


// ============================================================
// ЛАУНЧЕР: сборки ставятся как экземпляры PineconeMC (форк Prism Launcher),
// который лежит в папке данных SkyNix. Вход в аккаунт (Ely.by или Microsoft) игрок
// выполняет только внутри самого лаунчера: SkyNix не трогает файлы аккаунтов.
// Формат сборки: zip-экспорт экземпляра из лаунчера (в нём есть instance.cfg и папка .minecraft).
// ============================================================

const PINECONE_VERSION = "11.1.2";

// ВПИШИТЕ контрольную сумму: скачайте файл PineconeMC-Windows-MSVC-Portable-<версия>.zip
// со страницы https://github.com/ElyPrismLauncher/Launcher/releases и выполните в PowerShell:
//   Get-FileHash .\PineconeMC-Windows-MSVC-Portable-11.1.2.zip -Algorithm SHA256
// Пока сумма пустая, приложение не скачивает лаунчер (так защищаемся от подмены файла).
const PINECONE_SHA256 = "BEDA3BD6CA041D6A3777DDFA0669FE8FAD3DBDB3B784DC5F4EEE31E1A7B62A3D";

const PINECONE_ZIP_URL =
    `https://github.com/ElyPrismLauncher/Launcher/releases/download/${PINECONE_VERSION}/PineconeMC-Windows-MSVC-Portable-${PINECONE_VERSION}.zip`;

// Адрес сервера, куда игра заходит сразу после запуска. Пусто: игрок выбирает сервер сам.
const LAUNCHER_JOIN_SERVER = "";

const { spawn: lcSpawn } = require("child_process");

// Файлы игрока, которые обновление сборки не трогает
const LC_KEEP = ["saves", "screenshots", "options.txt", "optionsof.txt", "optionsshaders.txt", "servers.dat", "logs", "crash-reports"];

// Папки, которые проверяются перед запуском (mods строго: лишние моды тоже считаются изменением)
const LC_CHECKED = [
    { dir: "config", strictExtras: true },
    { dir: "mods", strictExtras: true },
    { dir: "resourcepacks", strictExtras: false },
    { dir: "shaderpacks", strictExtras: false }
];

const lcRoot = () => path.join(app.getPath("userData"), "launcher");
const lcPrismDir = () => path.join(lcRoot(), "pinecone");
const lcInstancesDir = () => path.join(lcPrismDir(), "instances");
const lcDownloadsDir = () => path.join(lcRoot(), "downloads");
const lcStateFile = () => path.join(lcRoot(), "installed.json");

function lcEnsureDirs() {
    fs.mkdirSync(lcInstancesDir(), { recursive: true });
    fs.mkdirSync(lcDownloadsDir(), { recursive: true });
}

function lcReadState() {
    try {
        const data = JSON.parse(fs.readFileSync(lcStateFile(), "utf8"));

        return data && data.builds && typeof data.builds === "object" ? data : { builds: {} };
    }
    catch {
        return { builds: {} };
    }
}

function lcWriteState(state) {
    fs.mkdirSync(lcRoot(), { recursive: true });

    const temp = lcStateFile() + ".tmp";

    fs.writeFileSync(temp, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(temp, lcStateFile());
}

function lcRun(command, args) {
    return new Promise((resolve, reject) => {
        const child = lcSpawn(command, args, { windowsHide: true });

        let stderr = "";

        if (child.stderr) child.stderr.on("data", chunk => { stderr += chunk; });

        child.on("error", reject);
        child.on("close", code => {
            if (code === 0) resolve();
            else reject(new Error(stderr.trim().slice(0, 300) || `Код выхода ${code}`));
        });
    });
}

async function lcExtract(zip, dest) {
    fs.mkdirSync(dest, { recursive: true });

    if (process.platform === "win32") {
        try {
            await lcRun("tar.exe", ["-xf", zip, "-C", dest]);
            return;
        }
        catch {
            // запасной способ ниже
        }

        const esc = text => String(text).replace(/'/g, "''");

        await lcRun("powershell.exe", [
            "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
            `Expand-Archive -LiteralPath '${esc(zip)}' -DestinationPath '${esc(dest)}' -Force`
        ]);

        return;
    }

    await lcRun("unzip", ["-q", "-o", zip, "-d", dest]);
}

// Имена файлов внутри zip (читаем только оглавление) для проверки до распаковки
function zipEntryNames(file) {
    const fd = fs.openSync(file, "r");

    try {
        const size = fs.fstatSync(fd).size;
        const tailLength = Math.min(size, 65557);
        const tail = Buffer.alloc(tailLength);

        fs.readSync(fd, tail, 0, tailLength, size - tailLength);

        let eocd = -1;

        for (let i = tailLength - 22; i >= 0; i--) {
            if (tail.readUInt32LE(i) === 0x06054b50) {
                eocd = i;
                break;
            }
        }

        if (eocd < 0) throw new Error("Повреждённый архив: нет оглавления.");

        const total = tail.readUInt16LE(eocd + 10);
        const cdSize = tail.readUInt32LE(eocd + 12);
        const cdOffset = tail.readUInt32LE(eocd + 16);

        if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
            throw new Error("Архив слишком большой или нестандартный (ZIP64). Экспортируйте сборку из лаунчера обычным zip.");
        }

        if (cdSize > 64 * 1024 * 1024) throw new Error("Слишком большое оглавление архива.");

        const cd = Buffer.alloc(cdSize);

        fs.readSync(fd, cd, 0, cdSize, cdOffset);

        const names = [];
        let pos = 0;

        while (pos + 46 <= cdSize && cd.readUInt32LE(pos) === 0x02014b50) {
            const nameLength = cd.readUInt16LE(pos + 28);
            const extraLength = cd.readUInt16LE(pos + 30);
            const commentLength = cd.readUInt16LE(pos + 32);

            if (((cd.readUInt32LE(pos+38)>>>16)&0xf000)===0xa000) throw Error("Ссылки внутри архива запрещены.");
            names.push(cd.slice(pos + 46, pos + 46 + nameLength).toString("utf8"));

            pos += 46 + nameLength + extraLength + commentLength;
        }

        return names;
    }
    finally {
        fs.closeSync(fd);
    }
}

function lcAssertSafeNames(names) {
    if (names.length > 200000) throw new Error("В архиве слишком много файлов.");

    for (const raw of names) {
        const name = raw.replace(/\\/g, "/");

        if (name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.split("/").includes("..")) {
            throw new Error("В архиве небезопасные пути. Установка остановлена.");
        }
    }
}

// Возвращает папку, в которой лежит instance.cfg: "" (в корне), имя папки или null
function lcFindInstanceRoot(names) {
    const clean = names.map(name => name.replace(/\\/g, "/"));

    if (clean.includes("instance.cfg")) return "";

    for (const name of clean) {
        const match = name.match(/^([^/]+)\/instance\.cfg$/);

        if (match) return match[1];
    }

    return null;
}

function lcFindExe() {
    const dir = lcPrismDir();

    if (!fs.existsSync(dir)) return null;

    let names;

    try {
        names = fs.readdirSync(dir).filter(name => /\.exe$/i.test(name));
    }
    catch {
        return null;
    }

    for (const wanted of ["pineconemc.exe", "prismlauncher.exe", "elyprismlauncher.exe"]) {
        const found = names.find(name => name.toLowerCase() === wanted);

        if (found) return path.join(dir, found);
    }

    const guess = names.find(name => /(prism|pinecone|ely)/i.test(name) && !/(updater|unins|crash)/i.test(name));

    return guess ? path.join(dir, guess) : null;
}

function lcFlatten(dir) {
    const entries = fs.readdirSync(dir);

    if (entries.some(name => /\.exe$/i.test(name))) return;

    const folders = entries.filter(name => fs.statSync(path.join(dir, name)).isDirectory());

    if (folders.length !== 1) return;

    const inner = path.join(dir, folders[0]);

    for (const name of fs.readdirSync(inner)) {
        fs.renameSync(path.join(inner, name), path.join(dir, name));
    }

    fs.rmdirSync(inner);
}

// Скачивает PineconeMC один раз: только фиксированную версию, только с GitHub, с проверкой SHA-256
async function lcEnsureLauncher(progressId) {
    const existing = lcFindExe();

    if (existing) return existing;

    if (process.platform !== "win32") throw new Error("Встроенный лаунчер поддерживается только на Windows.");
    if (process.arch === "arm64") throw new Error("Для Windows на ARM встроенный лаунчер пока не поддерживается.");

    if (!/^[0-9a-f]{64}$/i.test(PINECONE_SHA256)) {
        throw new Error("В приложении не задана контрольная сумма лаунчера (PINECONE_SHA256 в main.js). Обратитесь к Архонту.");
    }

    lcEnsureDirs();

    const zip = path.join(lcDownloadsDir(), `PineconeMC-${PINECONE_VERSION}.zip`);
    const response = await fetch(PINECONE_ZIP_URL, { redirect: "follow", signal: AbortSignal.timeout(15 * 60 * 1000) });

    if (!hostAllowed(response.url || PINECONE_ZIP_URL, ["github.com", "githubusercontent.com"])) {
        throw new Error("Загрузка лаунчера перенаправлена на неизвестный адрес и остановлена.");
    }

    if (!response.ok || !response.body) throw new Error(`Не удалось скачать лаунчер (${response.status}).`);

    const total = Number(response.headers.get("content-length")) || 0;
    const hash = bdCrypto.createHash("sha256");

    let received = 0;
    let last = 0;

    const counter = new bdTransform({
        transform(chunk, encoding, callback) {
            hash.update(chunk);
            received += chunk.length;

            if (Date.now() - last > 120) {
                last = Date.now();
                sendBuildsProgress({ id: progressId, phase: "launcher", received, total });
            }

            callback(null, chunk);
        }
    });

    try {
        await bdPipeline(bdReadable.fromWeb(response.body), counter, fs.createWriteStream(zip));

        if (hash.digest("hex").toLowerCase() !== PINECONE_SHA256.toLowerCase()) {
            throw new Error("Контрольная сумма лаунчера не совпала. Установка остановлена.");
        }

        sendBuildsProgress({ id: progressId, phase: "extract" });

        const temp = path.join(lcRoot(), "pinecone.tmp");

        fs.rmSync(temp, { recursive: true, force: true });

        await lcExtract(zip, temp);
        lcFlatten(temp);

        fs.mkdirSync(lcPrismDir(), { recursive: true });

        for (const name of fs.readdirSync(temp)) {
            const target = path.join(lcPrismDir(), name);

            fs.rmSync(target, { recursive: true, force: true });
            fs.renameSync(path.join(temp, name), target);
        }

        fs.rmSync(temp, { recursive: true, force: true });

        // Режим портативной установки: всё хранится рядом с лаунчером
        const portable = path.join(lcPrismDir(), "portable.txt");

        if (!fs.existsSync(portable)) fs.writeFileSync(portable, "");
    }
    finally {
        try { fs.unlinkSync(zip); } catch { }
    }

    const exe = lcFindExe();

    if (!exe) throw new Error("В скачанном лаунчере не найден исполняемый файл.");

    return exe;
}

/* ---------------- проверка файлов сборки ---------------- */

function lcGameDir(instanceDir) {
    for (const name of [".minecraft", "minecraft"]) {
        const full = path.join(instanceDir, name);

        if (fs.existsSync(full)) return full;
    }

    return null;
}

function lcWalk(dir) {
    const out = {};

    const walk = (current, relative) => {
        let entries;

        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        }
        catch {
            return;
        }

        for (const entry of entries) {
            const full = path.join(current, entry.name);
            const rel = relative ? relative + "/" + entry.name : entry.name;

            if (entry.isDirectory()) {
                walk(full, rel);
            }
            else if (entry.isFile() && !/^(thumbs\.db|\.ds_store|desktop\.ini)$/i.test(entry.name)) {
                try {
                    out[rel] = fs.statSync(full).size;
                }
                catch { }
            }
        }
    };

    walk(dir, "");

    return out;
}

function lcSnapshot(gameDir) {
    const snapshot = {};

    for (const { dir } of LC_CHECKED) {
        snapshot[dir] = lcWalk(path.join(gameDir, dir));
    }

    return snapshot;
}

function lcVerify(record) {
    const game = lcGameDir(path.join(lcInstancesDir(), record.folder));

    if (!game) return { ok: false, missing: 0, changed: 0, extra: 0, signature: "no-game", message: "Папка игры не найдена." };

    const now = lcSnapshot(game);
    const was = record.files || {};
    const problems = [];

    let missing = 0;
    let changed = 0;
    let extra = 0;

    for (const { dir, strictExtras } of LC_CHECKED) {
        const before = was[dir] || {};
        const after = now[dir] || {};

        for (const key of Object.keys(before)) {
            if (!(key in after)) {
                missing += 1;
                problems.push(`-${dir}/${key}`);
            }
            else if (after[key] !== before[key]) {
                changed += 1;
                problems.push(`~${dir}/${key}`);
            }
        }

        if (strictExtras) {
            for (const key of Object.keys(after)) {
                if (!(key in before)) {
                    extra += 1;
                    problems.push(`+${dir}/${key}`);
                }
            }
        }
    }

    const parts = [];

    if (missing) parts.push(`удалено файлов: ${missing}`);
    if (changed) parts.push(`изменено: ${changed}`);
    if (extra) parts.push(`лишних модов: ${extra}`);

    return {
        ok: problems.length === 0,
        missing,
        changed,
        extra,
        signature: bdCrypto.createHash("sha1").update(problems.sort().join("\n")).digest("hex"),
        message: parts.length ? parts.join(", ") + "." : ""
    };
}

/* ---------------- установка и обновление ---------------- */

// Rebuild the exported instance in staging. Reuse local files only after verifying their hash.
async function lcRebuildPatch(zip,temp,previous,signal) {
    const entries=zipEntryNames(zip);
    if(!entries.includes("manifest.json") || entries.some(n=>!/^(\d+|manifest\.json)$/.test(n))) throw Error("Invalid patch");
    const parts=path.join(temp,"parts"), root=path.join(temp,"instance");
    await lcExtract(zip,parts);
    const list=JSON.parse(fs.readFileSync(path.join(parts,"manifest.json"),"utf8"));
    if(!Array.isArray(list) || list.length>200000) throw Error("Invalid manifest");
    const base=fs.realpathSync(previous)+path.sep;
    const seen=new Set();
    for(const [i,row] of list.entries()) {
        signal.throwIfAborted();
        const [name,digest,reuse]=row;
        if(!name || /[\\:<>"|?*\x00-\x1f]/.test(name) || name.split("/").some(n=>!n || /[. ]$/.test(n) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) ||
           seen.has(name.toLowerCase()) || !/^[a-f0-9]{64}$/.test(digest)) throw Error("Invalid path or hash");
        seen.add(name.toLowerCase());
        const from=reuse?fs.realpathSync(path.join(previous,name)):path.join(parts,String(i));
        if((reuse && !from.startsWith(base)) || !fs.lstatSync(from).isFile()) throw Error("Invalid source");
        const dest=path.join(root,name);
        fs.mkdirSync(path.dirname(dest),{recursive:true});
        await fs.promises.copyFile(from,dest,fs.constants.COPYFILE_EXCL);
        const hash=bdCrypto.createHash("sha256");
        for await(const chunk of fs.createReadStream(dest,{signal})) hash.update(chunk);
        if(hash.digest("hex")!==digest) throw Error("Patch mismatch");
    }
    if(!seen.has("instance.cfg") || !lcGameDir(root)) throw Error("Incomplete instance");
    return root;
}

async function lcStage(id,info,controller,zip,temp,finalDir) {
    const old=lcReadState().builds[id];
    if(old && info.patchFrom && info.patchFrom===old.updatedAt && fs.existsSync(finalDir)){
        try {
            const data=await buildsJson("/api/builds/link?id="+encodeURIComponent(id));
            if(!data.patch || data.patch.from!==old.updatedAt || data.updatedAt!==info.updatedAt) throw Error("Patch expired");
            const source=await openLinkStream(parseBuildLink(data.patch.url),controller.signal,false);
            await saveBuildSource(source,zip,{sha256:data.patch.sha256},id,controller);
            sendBuildsProgress({id,phase:"extract"});
            return await lcRebuildPatch(zip,temp,finalDir,controller.signal);
        } catch(e) {
            controller.signal.throwIfAborted();
            log.warn("Patch unavailable, downloading full build",e.code || "mismatch");
            fs.rmSync(temp,{recursive:true,force:true});
        }
    }
    for(let attempt=0;attempt<3;attempt++){
        try{
            const source=await openBuildSource(id,info,controller);
            await saveBuildSource(source,zip,info,id,controller);
            break;
        }catch(e){
            if(attempt===2 || controller.signal.aborted || !/ECONN|ETIMEDOUT|network|fetch failed|interrupted|terminated|socket|ERR_|прерва|контрольная сумма|не архив/i.test(e.message+" "+e.code))throw e;
            await new Promise(resolve=>setTimeout(resolve,1000*(attempt+1)));
        }
    }
    sendBuildsProgress({id,phase:"extract"});
    const names=zipEntryNames(zip);
    lcAssertSafeNames(names);
    const prefix=lcFindInstanceRoot(names);
    if(prefix===null) throw Error("Архив не содержит instance.cfg. Используйте экспорт экземпляра лаунчера.");
    await lcExtract(zip,temp);
    return prefix?path.join(temp,prefix):temp;
}


async function lcInstall(id, controller) {
    const list = await buildsJson("/api/builds/list");
    const info = (list.builds || []).find(item => item.id === id);

    if (!info) throw new Error("Эта сборка больше недоступна.");

    await lcEnsureLauncher(id);

    lcEnsureDirs();

    const zip = path.join(lcDownloadsDir(), `${id}.zip.part`);

    try {
        const folder = `skynix-${id}`;
        const temp = path.join(lcInstancesDir(), `.tmp-${id}`);
        const oldDir = path.join(lcInstancesDir(), `.old-${id}`);
        const finalDir = path.join(lcInstancesDir(), folder);

        fs.rmSync(temp, { recursive: true, force: true });
        if(fs.existsSync(oldDir) && !fs.existsSync(finalDir)) fs.renameSync(oldDir,finalDir);
        const newRoot=await lcStage(id,info,controller,zip,temp,finalDir);
        controller.signal.throwIfAborted();

        if (!fs.existsSync(path.join(newRoot, "instance.cfg"))) throw new Error("После распаковки не найден instance.cfg.");

        const newGame = lcGameDir(newRoot);

        if (!newGame) throw new Error("В экземпляре нет папки .minecraft.");

        const existed = fs.existsSync(finalDir);

        try {
            if (existed) {
                // Данные игрока (миры, настройки, скриншоты) переносим в новую версию
                const oldGame = lcGameDir(finalDir);

                if (oldGame) {
                    for (const name of LC_KEEP) {
                        const from = path.join(oldGame, name);

                        if (!fs.existsSync(from)) continue;

                        const to = path.join(newGame, name);

                        fs.rmSync(to, { recursive: true, force: true });
                        fs.cpSync(from, to, {recursive:true,verbatimSymlinks:true});
                    }
                }

                controller.signal.throwIfAborted();
                fs.rmSync(oldDir,{recursive:true,force:true});
                fs.renameSync(finalDir, oldDir);
            }

            fs.renameSync(newRoot, finalDir);
        }
        catch (error) {
            if (existed && fs.existsSync(oldDir) && !fs.existsSync(finalDir)) {
                try { fs.renameSync(oldDir, finalDir); } catch { }
            }

            throw new Error("Не удалось заменить файлы сборки. Закройте игру и повторите. (" + (error && error.code || error.message) + ")");
        }

        fs.rmSync(temp, { recursive: true, force: true });
        fs.rmSync(oldDir, { recursive: true, force: true });

        const state = lcReadState();
        const game = lcGameDir(finalDir);

        state.builds[id] = {
            id,
            name: info.name,
            version: info.version,
            mc: info.mc,
            loader: info.loader,
            updatedAt: info.updatedAt,
            installedAt: new Date().toISOString(),
            folder,
            files: game ? lcSnapshot(game) : {},
            accepted: ""
        };

        lcWriteState(state);

        return { id, name: info.name, version: info.version };
    }
    catch (error) {
        if (controller.signal.aborted || (error && error.name === "AbortError")) {
            throw new Error("Установка отменена.");
        }

        throw friendlyNetworkError(error);
    }
    finally {
        try { fs.unlinkSync(zip); } catch { }
    }
}

function lcHasAccount() {
    try {
        const data = JSON.parse(fs.readFileSync(path.join(lcPrismDir(), "accounts.json"), "utf8"));

        return Array.isArray(data.accounts) && data.accounts.length > 0;
    }
    catch {
        return false;
    }
}

function lcSpawnDetached(exe, args) {
    return new Promise((resolve, reject) => {
        let child;

        try {
            child = lcSpawn(exe, args, { cwd: lcPrismDir(), detached: true, stdio: "ignore" });
        }
        catch (error) {
            reject(error);
            return;
        }

        child.once("error", reject);
        child.once("spawn", () => {
            child.unref();
            resolve();
        });
    });
}

function lcCheckId(id) {
    if (!BUILD_ID_RE.test(String(id))) throw new Error("Некорректная сборка.");
}

// Скин игрока для 3D-просмотра на главной. Скачиваем в приложении (без ограничений CORS),
// принимаем только настоящий PNG 64x64 или 64x32 небольшого размера.
// Какой сервис скинов использует ваш сервер, подставьте в SKIN_URL ({nick} заменяется на ник).
const SKIN_URL = "https://skinsystem.ely.by/skins/{nick}.png";
const skinCache = new Map();

ipcMain.handle("skin-get", async (event,nick,source="ely") => {
    const name = String(nick || "");

    if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return null;

    const hit = skinCache.get(source+":"+name.toLowerCase());

    if (hit && hit.until > Date.now()) return hit.value;

    let value = null;

    try {
        const response = await fetch(await skyTexture(source,name), {
            redirect: "follow",
            signal: AbortSignal.timeout(8000)
        });

        if (response.ok) {
            const bytes = Buffer.from(await response.arrayBuffer());
            const png = bytes.length > 100 && bytes.length < 100 * 1024 &&
                bytes.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

            if (png) {
                const width = bytes.readUInt32BE(16);
                const height = bytes.readUInt32BE(20);

                if (width === 64 && (height === 64 || height === 32)) {
                    value = "data:image/png;base64," + bytes.toString("base64");
                }
            }
        }
    }
    catch {
        value = null;
    }

    skinCache.set(source+":"+name.toLowerCase(), { value, until: Date.now() + (value ? 10 * 60 * 1000 : 2 * 60 * 1000) });

    return value;
});

ipcMain.handle("launcher-state", async () => {
    const allowed=discordSession?.status==="member"?null:new Set(((await buildsJson("/api/builds/list")).builds||[]).map(x=>x.id));
    const state = lcReadState();

    return {
        supported: process.platform === "win32",
        ready: Boolean(lcFindExe()),
        root: lcRoot(),
        installed: Object.values(state.builds).filter(x=>!allowed||allowed.has(x.id)).map(record => ({
            id: record.id,
            name: record.name,
            version: record.version,
            mc: record.mc,
            loader: record.loader,
            updatedAt: record.updatedAt,
            installedAt: record.installedAt
        }))
    };
});

ipcMain.handle("launcher-install", async (event, id) => {
    lcCheckId(id);

    if (buildDownloads.has(id)) throw new Error("Эта сборка уже устанавливается или скачивается.");

    const controller = new AbortController();

    buildDownloads.set(id, controller);

    try {
        return await lcInstall(id, controller);
    }
    finally {
        buildDownloads.delete(id);
    }
});

ipcMain.handle("launcher-play", async (event, id, options) => {
    lcCheckId(id);

    const ignore = new Set(Array.isArray(options && options.ignore) ? options.ignore : []);
    const state = lcReadState();
    const record = state.builds[id];

    if (!record) throw new Error("Сборка не установлена.");

    const exe = lcFindExe();
    const instanceDir = path.join(lcInstancesDir(), record.folder);

    if (!exe) throw new Error("Лаунчер не найден. Установите сборку заново.");
    if (!fs.existsSync(path.join(instanceDir, "instance.cfg"))) throw new Error("Файлы сборки не найдены. Установите её заново.");

    // Одна проверка каталога: снята ли сборка с поддержки и вышло ли обновление
    let info = null;
    let catalogOk = false;

    try {
        const list = await buildsJson("/api/builds/list");

        info = (list.builds || []).find(item => item.id === id) || null;
        catalogOk = true;
    }
    catch {
        // нет сети или сервер недоступен: играем с тем, что есть
    }

    if(discordSession?.status!=="member" && !info)throw Error("Не удалось подтвердить доступ к сборке.");
    if(catalogOk && !info){const identity=await fetch(WORKER_URL+"/api/discord/whoami",{headers:buildsHeaders()});if(!identity.ok||(await identity.json()).status!=="member")throw Error("Нет доступа к сборке.");}
    if (catalogOk && !info && !ignore.has("removed")) {
        return {
            status: "confirm",
            reason: "removed",
            message: `Сборка «${record.name}» больше не поддерживается SkyNix. Хотите её запустить?`
        };
    }

    if (info && Date.parse(info.updatedAt) > Date.parse(record.updatedAt) && !ignore.has("update")) {
        return {
            status: "confirm",
            reason: "update",
            message: `Для сборки «${record.name}» вышло обновление.`
        };
    }

    const check = lcVerify(record);

    if (!check.ok) {
        if (ignore.has("modified")) {
            // Игрок выбрал «играть как есть»: больше не спрашиваем про эти же изменения
            record.accepted = check.signature;
            lcWriteState(state);
        }
        else if (record.accepted !== check.signature) {
            return {
                status: "confirm",
                reason: "modified",
                message: `Файлы сборки «${record.name}» отличаются от оригинала: ${check.message}`
            };
        }
    }

    if (!lcHasAccount()) {
        await lcSpawnDetached(exe, ["--dir", lcPrismDir()]);

        return {
            status: "account",
            message:
                "Откроется лаунчер. Войдите в аккаунт (Ely.by или Microsoft) в меню аккаунтов, " +
                "закройте окно лаунчера и нажмите «Играть» ещё раз."
        };
    }

    const args = ["--dir", lcPrismDir(), "--launch", record.folder];

    if (LAUNCHER_JOIN_SERVER) args.push("--server", LAUNCHER_JOIN_SERVER);

    await lcSpawnDetached(exe, args);

    const afterLaunch = readSettings().onGameLaunch;

    if (mainWindow && !mainWindow.isDestroyed()) {
        if (afterLaunch === "minimize") mainWindow.minimize();
        else if (afterLaunch === "tray") mainWindow.hide();
    }

    return { status: "started" };
});

// Открыть лаунчер, чтобы войти в аккаунт или сменить его
ipcMain.handle("launcher-accounts", async () => {
    const exe = lcFindExe();

    if (!exe) throw new Error("Лаунчер ещё не установлен: сначала установите любую сборку.");

    await lcSpawnDetached(exe, ["--dir", lcPrismDir()]);

    return true;
});

ipcMain.handle("launcher-remove", async (event, id) => {
    lcCheckId(id);

    const state = lcReadState();
    const record = state.builds[id];

    if (!record) return true;

    const dir = path.join(lcInstancesDir(), record.folder);

    if (!/^skynix-[a-z0-9-]{4,40}$/.test(record.folder) || !dir.startsWith(lcInstancesDir() + path.sep)) {
        throw new Error("Некорректная папка сборки.");
    }

    try {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    catch {
        throw new Error("Не удалось удалить файлы. Закройте игру и повторите.");
    }

    delete state.builds[id];
    lcWriteState(state);

    return true;
});

ipcMain.handle("launcher-open-folder", async (event, id) => {
    lcCheckId(id);

    const record = lcReadState().builds[id];

    if (!record) throw new Error("Сборка не установлена.");

    const dir = path.join(lcInstancesDir(), record.folder);

    if (!fs.existsSync(dir)) throw new Error("Папка сборки не найдена.");

    const error = await shell.openPath(lcGameDir(dir) || dir);

    if (error) throw new Error(error);

    return true;
});

ipcMain.handle("shoot-people", () => telegramProfileRequest("/api/profile/shoot-people", "GET"));
ipcMain.handle("shoots-get", () => telegramProfileRequest("/api/profile/shoots", "GET"));
ipcMain.handle("shoot-submit", (event, data) => tgPost("/api/profile/shoot-submit", data));
ipcMain.handle("shoot-decide", (event, data) => tgPost("/api/profile/shoot-decide", data));
ipcMain.handle("shoot-publish", (event, data) => tgPost("/api/profile/shoot-publish", data));

ipcMain.handle("news-post", async (event, data) => {
    requireDiscordSession();

    const text = String((data && data.text) || "").trim();
    const targets = Array.isArray(data && data.targets) ? data.targets : [];

    if (!text) throw new Error("Напишите текст сообщения.");
    if (!targets.length) throw new Error("Выберите, куда отправить.");

    const tgTargets = targets.filter(x => x === "main" || x === "recruits");
    const report = [];

    if (targets.includes("discord")) {
        try {
            await discordApiPost("/api/discord/news-post", { text });
            report.push({ target: "discord", ok: true });
        } catch (error) {
            report.push({ target: "discord", ok: false, error: String(error && error.message || error) });
        }
    }

    if (tgTargets.length) {
        try {
            const res = await tgPost("/api/profile/news-post", { text, targets: tgTargets });
            for (const r of res.results || []) report.push(r);
        } catch (error) {
            for (const target of tgTargets) {
                report.push({ target, ok: false, error: String(error && error.message || error) });
            }
        }
    }

    return { ok: report.some(r => r.ok), results: report };
});

// Пуши о съёмках: Архону — новая заявка; автору — одобрено/отклонено
function shootsSeenPath() {
    return path.join(USER_DATA, "shoots-seen.json");
}

function showShootToast(title, body) {
    if (!notifyAllowed("shoots")) return;

    try {
        if (!Notification.isSupported()) return;

        const options = { title: "SkyNix — " + L(title), body: String(body || "").slice(0, 220) };
        const iconPath = path.join(__dirname, "assets", "icon.ico");
        if (fs.existsSync(iconPath)) options.icon = iconPath;

        options.silent = notifySilent();
        const toast = new Notification(options);

        toast.on("click", () => {
            showMainWindow();
            try {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send("open-notifications");
                }
            } catch {}
        });

        toast.show();
    } catch {}
}

let lastShootSig = null;

async function pollShoots() {
    if (!discordSession || discordLogoutRequested) return;

    try {
        const data = await telegramProfileRequest("/api/profile/shoots", "GET");

        let seen = null;

        try {
            seen = JSON.parse(fs.readFileSync(shootsSeenPath(), "utf8"));
        } catch {
            seen = null;
        }

        const known = new Set(seen && Array.isArray(seen.keys) ? seen.keys : []);
        const fresh = Date.now() - (seen ? 24 * 60 * 60 * 1000 : 10 * 60 * 1000);
        const keys = [];

        for (const r of data.pending || []) {
            const key = "p:" + r.id;
            keys.push(key);
            if (!known.has(key) && (r.at || 0) > fresh) {
                showShootToast("Заявка на съёмки", r.by + ": " + r.title);
            }
        }

        for (const r of data.reports || []) {
            const key = "r:" + r.id;
            keys.push(key);
            if (!known.has(key) && (r.at || 0) > fresh) {
                showShootToast("Опрос закрыт", r.missing.length ? ("Не ответили: " + r.missing.length + " — " + r.title) : (r.title + ": проголосовали все"));
            }
        }

        for (const r of data.mine || []) {
            if (r.status === "pending") continue;
            const key = "m:" + r.id + ":" + r.status;
            keys.push(key);
            if (!known.has(key) && (r.decidedAt || r.at || 0) > fresh) {
                showShootToast(
                    r.status === "sent" ? "Съёмки одобрены" : "Съёмки отклонены",
                    r.status === "sent" ? r.title : (L("Причина: ") + r.reason)
                );
            }
        }

        try {
            fs.writeFileSync(shootsSeenPath(), JSON.stringify({ keys: [...new Set([...keys, ...known])].slice(0, 200) }));
        } catch {}

        const sig = JSON.stringify([(data.pending || []).map(r => r.id), (data.mine || []).map(r => [r.id, r.status])]);

        if (sig !== lastShootSig) {
            lastShootSig = sig;
            if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
                mainWindow.webContents.send("shoots-changed", data);
            }
        }
    } catch {
        // не участник или воркер недоступен — тихо
    }
}

// ---- Новости: уведомления приложения и обновление окна ----
const NEWS_POLL_MS = 2 * 60 * 1000;
let lastNewsSig = null;

function newsSeenPath() {
    return path.join(USER_DATA, "news-seen.json");
}

function readNewsSeen() {
    try {
        const raw = JSON.parse(fs.readFileSync(newsSeenPath(), "utf8"));
        return Array.isArray(raw.ids) ? raw : null;
    } catch {
        return null;
    }
}

function showNewsToast(item) {
    if (!notifyAllowed("news")) return;

    try {
        if (!Notification.isSupported()) return;

        const title = item.platform === "telegram"
            ? L("Новости · группа Telegram")
            : L("Новости · группа Discord");

        const options = {
            title: "SkyNix — " + title + (item.platform === "telegram" && item.group ? " (" + L(item.group) + ")" : ""),
            body: String(item.text || "").slice(0, 220)
        };

        const iconPath = path.join(__dirname, "assets", "icon.ico");
        if (fs.existsSync(iconPath)) options.icon = iconPath;

        options.silent = notifySilent();
        const toast = new Notification(options);

        toast.on("click", () => {
            showMainWindow();
            try {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send("open-notifications");
                }
            } catch {}
        });

        toast.show();
    } catch (error) {
        log.warn("Не удалось показать уведомление о новости:", error && error.message);
    }
}

async function pollNews() {
    if (!discordSession || discordLogoutRequested) return;

    try {
        const items = await fetchNewsItems();

        const seen = readNewsSeen();
        const seenIds = new Set(seen ? seen.ids : []);

        // Первый запуск: старые новости (старше 10 минут) только запоминаем,
        // свежие показываем. Дальше показываем всё, чего ещё не было (не старше суток).
        const freshAfter = Date.now() - (seen ? 24 * 60 * 60 * 1000 : 10 * 60 * 1000);

        for (const item of items.slice().reverse()) {
            if (!seenIds.has(item.id) && (item.at || 0) > freshAfter) {
                log.info("Новость: показываю уведомление", item.id);
                showNewsToast(item);
            }
        }

        const ids = [...new Set([...items.map(i => i.id), ...seenIds])].slice(0, 200);

        try {
            fs.writeFileSync(newsSeenPath(), JSON.stringify({ ids }));
        } catch {}

        const sig = JSON.stringify(items.map(i => [i.id, i.text]));

        if (sig !== lastNewsSig) {
            lastNewsSig = sig;

            if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
                mainWindow.webContents.send("news-changed", items);
            }
        }
    } catch (error) {
        log.warn("Проверка новостей не удалась:", error && error.message);
    }
}

ipcMain.handle("application-replies-get", async () => {
    try {
        const data = await telegramProfileRequest("/api/profile/application-replies", "GET");
        return { items: data.items || [] };
    } catch (error) {
        return { items: [], error: String(error && error.message || error) };
    }
});
let stopHost;
const hostFile=()=>path.join(app.getPath("userData"),"local-host.bin");
function readHost(){
    if(!fs.existsSync(hostFile()))return {};
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(hostFile())));
}
function runHost(cfg){
    if(stopHost)stopHost();
    stopHost=require("./host-agent/host-agent.js")(cfg);
}
app.whenReady().then(()=>{try{const cfg=readHost();if(cfg.serverDir)runHost(cfg)}catch{log.warn("Агент не запущен")}});
ipcMain.handle("host-local",async(event,op,data)=>{
    if(!isBuildsArchon() || event.sender!==mainWindow?.webContents)throw Error("Только Архонт");
    if(op==="stop"){stopHost?.();stopHost=null;fs.rmSync(hostFile(),{force:true});return {text:"Агент отключён."}}
    if(op==="pick"){
        const r=await dialog.showOpenDialog(mainWindow,{properties:["openFile"],filters:[{name:"start.bat",extensions:["bat"]}]});
        return {file:r.filePaths[0]};
    }
    const old=readHost();
    if(op==="read")return old.serverDir?{file:path.join(old.serverDir,"start.bat"),text:"Агент настроен. RCON "+(old.rcon?"включён":"не настроен")}:{};
    const identity=await fetch(WORKER_URL+"/api/discord/whoami",{headers:buildsHeaders(),signal:AbortSignal.timeout(15000)});
    if(!identity.ok || (await identity.json()).role!=="Архонт")throw Error("Не удалось подтвердить роль Архонта");
    const file=String(data.file||"").trim();
    if(!/^[a-z]:[\\/]/i.test(file)||path.basename(file).toLowerCase()!=="start.bat"||!fs.statSync(file).isFile())throw Error("Укажите локальный файл start.bat");
    const serverDir=path.dirname(file),prop=path.join(serverDir,"server.properties");
    const p=Object.fromEntries((fs.existsSync(prop)?fs.readFileSync(prop,"utf8"):"").split(/\r?\n/).filter(x=>x.includes("=")).map(x=>[x.split("=")[0].trim(),x.slice(x.indexOf("=")+1).trim()]));
    const hostKey=data.key.trim()||old.hostKey;
    if(!hostKey||hostKey.length<20)throw Error("Укажите HOST_KEY длиной от 20 символов");
    const password=data.password||p["rcon.password"]||(old.serverDir===serverDir&&old.rcon?.password);
    const cfg={workerUrl:WORKER_URL,hostKey,serverDir,startCommand:"start.bat",port:+p["server-port"]||25565,logDir:app.getPath("userData"),stopWaitSeconds:90,minPollMs:10000,maxPollMs:300000,
        rcon:password&&p["enable-rcon"]!=="false"?{host:"127.0.0.1",port:+p["rcon.port"]||25575,password}:null};
    const confirm=await dialog.showMessageBox(mainWindow,{type:"question",buttons:["Отмена","Подключить"],defaultId:0,cancelId:0,message:"Разрешить агенту запускать этот файл по команде Архонта?",detail:file});
    if(confirm.response!==1)return {};
    fs.writeFileSync(hostFile(),safeStorage.encryptString(JSON.stringify(cfg)));runHost(cfg);
    return {text:"Агент запущен. "+(cfg.rcon?"RCON настроен.":"Для остановки включите RCON в server.properties.")};
});

async function skyTexture(source,name){
    if(source==="tl")return "https://auth.tlauncher.org/skin/fileservice/skins/skin_"+name+".png";
    if(source!=="official")return "https://skinsystem.ely.by/skins/"+name+".png";
    const load=async url=>{
        const http=typeof window!=="undefined"&&window.Capacitor?.Plugins?.CapacitorHttp;
        if(http)return (await http.get({url,responseType:"json",connectTimeout:8000,readTimeout:8000})).data;
        const r=await fetch(url,{signal:AbortSignal.timeout(8000)});
        if(!r.ok)throw Error("Minecraft");return r.json();
    };
    const {id}=await load("https://api.minecraftservices.com/minecraft/profile/lookup/name/"+name);
    if(!/^[a-f0-9]{32}$/i.test(id))throw Error("Minecraft ID");
    const profile=await load("https://sessionserver.mojang.com/session/minecraft/profile/"+id);
    const skin=JSON.parse(atob(profile.properties.find(p=>p.name==="textures").value)).textures.SKIN.url;
    if(!/^https?:\/\/textures\.minecraft\.net\/texture\/[a-f0-9]+$/i.test(skin))throw Error("Minecraft skin");
    return skin.replace("http:","https:");
}
