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
    powerMonitor
} = require("electron");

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
// Version 2.3.1
// ============================================================

// CONFIG
const APP_VERSION = "2.3.1";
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
    app.quit();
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
            argument.startsWith("skynix://")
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

function handleDiscordCallback(callbackUrl) {
    if (typeof callbackUrl !== "string") return;

    if (!callbackUrl.startsWith("skynix://")) return;

    if (callbackUrl.length > 16000) return;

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

function readSettings() {
    const defaults = { autostart: true, closeToTray: true, lang: "ru" };
    try {
        const raw = JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
        return {
            autostart: raw.autostart !== false,
            closeToTray: raw.closeToTray !== false,
            lang: raw.lang === "en" ? "en" : "ru"
        };
    } catch {
        return defaults;
    }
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
            "Telegram Worker вернул некорректный ответ:\n" +
            text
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
                !startedAtWindowsLogin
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
            mainWindow = null;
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

        deleteDiscordSession();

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

function pollDelay() {
    const active =
        mainWindow &&
        !mainWindow.isDestroyed() &&
        mainWindow.isVisible() &&
        !mainWindow.isMinimized() &&
        mainWindow.isFocused();

    return active ? 3 * 60 * 1000 : 10 * 60 * 1000;
}

async function pollEverything(force) {
    if (!discordSession || discordLogoutRequested) return;

    try {
        if (!force && powerMonitor.getSystemIdleTime() > 20 * 60) return;
    }
    catch { }

    lastPollAt = Date.now();

    await pollModerationNotices();

    // Новости и съёмки меняются редко: раз в 10 минут (окно открыто) или 20 минут (трей).
    // При возврате в окно обновляем не чаще раза в 2 минуты.
    const slowEvery = pollDelay() === 3 * 60 * 1000 ? 10 * 60 * 1000 : 20 * 60 * 1000;
    const minGap = force ? 2 * 60 * 1000 : slowEvery;

    if (Date.now() - lastSlowPoll >= minGap) {
        lastSlowPoll = Date.now();
        await pollNews();
        await pollShoots();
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
    app.on("browser-window-focus", () => {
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
    const next = Object.assign(readSettings(), {
        autostart: patch && typeof patch.autostart === "boolean" ? patch.autostart : undefined,
        closeToTray: patch && typeof patch.closeToTray === "boolean" ? patch.closeToTray : undefined,
        lang: patch && (patch.lang === "en" || patch.lang === "ru") ? patch.lang : undefined
    });
    const current = readSettings();
    const merged = {
        autostart: next.autostart === undefined ? current.autostart : next.autostart,
        closeToTray: next.closeToTray === undefined ? current.closeToTray : next.closeToTray,
        lang: next.lang === undefined ? current.lang : next.lang
    };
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
        /fetch failed|socket hang up|ECONNRESET/i.test(text)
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

    const stream = file.download();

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
        let source;

        if (info.source === "link") {
            const linkData = await buildsJson(`/api/builds/link?id=${encodeURIComponent(id)}`);

            source = await openLinkStream(parseBuildLink(linkData.url), controller.signal, false);
        }
        else {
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

            source = {
                stream,
                size: Number(response.headers.get("content-length")) || 0,
                close: () => stream.destroy()
            };
        }

        const onAbort = () => source.close();

        controller.signal.addEventListener("abort", onAbort);

        const total = source.size || info.size || 0;
        const hash = bdCrypto.createHash("sha256");

        let last = 0;

        const counter = new bdTransform({
            transform(chunk, encoding, callback) {
                hash.update(chunk);
                received += chunk.length;

                if (Date.now() - last > 120) {
                    last = Date.now();
                    sendBuildsProgress({ id, received, total });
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

        sendBuildsProgress({ id, received, total: total || received });

        if (!looksLikeZip(temp)) {
            throw new Error("Скачался не архив. Проверьте ссылку: доступ к файлу должен быть открыт, а файл должен быть .zip.");
        }

        if (info.sha256 && hash.digest("hex") !== info.sha256) {
            throw new Error("Файл скачался с ошибкой: контрольная сумма не совпала. Попробуйте ещё раз.");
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
            body: JSON.stringify({ id, meta, link: { url: info.url }, size })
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
    try {
        if (!Notification.isSupported()) return;

        const options = { title: "SkyNix — " + L(title), body: String(body || "").slice(0, 220) };
        const iconPath = path.join(__dirname, "assets", "icon.ico");
        if (fs.existsSync(iconPath)) options.icon = iconPath;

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