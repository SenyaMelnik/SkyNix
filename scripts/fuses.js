// Отключает в собранном SkyNix.exe лазейки Electron, которыми можно запустить
// приложение как обычный Node.js или подсунуть чужой код.
const path = require("path");
const { flipFuses, FuseVersion, FuseV1Options } = require("@electron/fuses");

exports.default = async function afterPack(context) {
    const exe = path.join(context.appOutDir, context.packager.appInfo.productFilename + ".exe");

    await flipFuses(exe, {
        version: FuseVersion.V1,
        [FuseV1Options.RunAsNode]: false,
        [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
        [FuseV1Options.EnableNodeCliInspectArguments]: false,
        [FuseV1Options.EnableCookieEncryption]: true,
        [FuseV1Options.OnlyLoadAppFromAsar]: true
    });
};
