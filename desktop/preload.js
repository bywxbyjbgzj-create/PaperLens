const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('paperlensDesktop', {
  isDesktop: true,
  platform: process.platform,
  development: process.defaultApp || !!process.env.PAPERLENS_DATA_DIR,
  previous: () => ipcRenderer.invoke('desktop:previous'),
  openPrevious: () => ipcRenderer.invoke('desktop:openPrevious'),
  setDataDir: (payload) => ipcRenderer.invoke('desktop:setDataDir',payload),
  selectFile: () => ipcRenderer.invoke('dialog:selectFile'),
  relaunch: () => ipcRenderer.invoke('desktop:relaunch'),
  selectDirectory: (defaultPath, title) =>
    ipcRenderer.invoke('dialog:selectDirectory', defaultPath, title),
  openPath: (targetPath) => ipcRenderer.invoke('shell:openPath', targetPath),
  openLicenses: () => ipcRenderer.invoke('shell:openLicenses'),
  openDocs: () => ipcRenderer.invoke('shell:openDocs'),
  getDesktopInfo: () => ipcRenderer.invoke('desktop:getInfo'),
  resetFrontendOverride: () => ipcRenderer.invoke('desktop:resetFrontendOverride'),
  setNativeTheme: (theme) => ipcRenderer.send('theme:setNative', theme),
})
