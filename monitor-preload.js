const { contextBridge, ipcRenderer } = require( 'electron' );

contextBridge.exposeInMainWorld( 'monitor', {
  onLog: ( cb ) => ipcRenderer.on( 'monitor-log', ( _e, entry ) => cb( entry ) ),
} );
