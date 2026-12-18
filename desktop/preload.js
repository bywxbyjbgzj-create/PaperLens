const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('paperlensDesktop', {
  isDesktop: true,
  selectDirectory: (defaultPath, title) =>
    ipcRenderer.invoke('dialog:selectDirectory', defaultPath, title),
  openPath: (targetPath) => ipcRenderer.invoke('shell:openPath', targetPath),
  openLicenses: () => ipcRenderer.invoke('shell:openLicenses'),
  openDocs: () => ipcRenderer.invoke('shell:openDocs'),
  getDesktopInfo: () => ipcRenderer.invoke('desktop:getInfo'),
  resetFrontendOverride: () => ipcRenderer.invoke('desktop:resetFrontendOverride'),
  setNativeTheme: (theme) => ipcRenderer.send('theme:setNative', theme),
})
