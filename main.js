const { autoUpdater } = require( 'electron-updater' );
const log             = require( 'electron-log' );

const { BrowserWindow, app, Notification, dialog } = require( 'electron' );
const { SerialPort }         = require( 'serialport' );
const { ReadlineParser }     = require( '@serialport/parser-readline' );
const path                   = require( 'path' );
const url                    = require( 'url' );
const regex                  = /(ST|US),(?:GS|GW),\s*([0-9.]+)\s*(lb|kg|kb)/g;
const currentEnvironment     = process.env.NODE_ENV;
const isOnline               = require( 'is-online' );
const manufacturerList = ['Prolific','FTDI'];

autoUpdater.logger                       = log;
autoUpdater.logger.transports.file.level = 'info';
log.info( 'App starting...' );

// Keep a global reference of the window object, if you don't, the window will
// be closed automatically when the JavaScript object is garbage collected.
let mainWindow, monitorWindow, units, status, port, currentWeight, scaleStatus;
let lastRawLine, lastPushed;

let windowOptions = {
  center: true,
  minWidth: 1000,
  minHeight: 768,
  width: 1366,
  height: 768,
};

// Send an entry to the small monitor window (and the log file).
// kind: 'raw' | 'push' | 'stable' | 'error' | '' (plain)
const monitorHistory = [];
let monitorReady     = false;

function monitorLog( text, kind = '', extra = {} ){
  log.info( text );
  const entry = { time: Date.now(), text, kind, ...extra };
  monitorHistory.push( entry );
  if(monitorHistory.length > 200) monitorHistory.shift();
  if(monitorReady && monitorWindow && !monitorWindow.isDestroyed()) {
	monitorWindow.webContents.send( 'monitor-log', entry );
  }
}

// The monitor is a testing aid: only shown in DEV/WINDEV, or when SHOW_MONITOR=1.
const showMonitor = currentEnvironment === 'DEV' || currentEnvironment === 'WINDEV' || process.env.SHOW_MONITOR === '1';

function createMonitorWindow(){
  if(!showMonitor) return;
  monitorWindow = new BrowserWindow( {
	width: 460,
	height: 340,
	title: 'Scale Monitor',
	autoHideMenuBar: true,
	alwaysOnTop: true,
	webPreferences: {
	  preload: path.join( __dirname, 'monitor-preload.js' ),
	  contextIsolation: true,
	  nodeIntegration: false,
	},
  } );
  monitorReady = false;
  monitorWindow.loadFile( path.join( __dirname, 'monitor.html' ) );
  // Replay anything logged before the window finished loading
  monitorWindow.webContents.on( 'did-finish-load', () => {
	monitorReady = true;
	monitorHistory.forEach( e => monitorWindow.webContents.send( 'monitor-log', e ) );
  } );
  monitorWindow.on( 'closed', () => { monitorWindow = null; monitorReady = false; } );
}

function readLine( line ){
  // log.info( 'Line ' + line );
  
  let parsedLine = '0.000';
  //ST,GW,    0.00 lb    -- From the new larger scale
  
  while((m = regex.exec( line )) !== null) {
	// This is necessary to avoid infinite loops with zero-width matches
	if(m.index === regex.lastIndex) {
	  regex.lastIndex++;
	}
	units        = m[ 3 ];
	parsedLine   = m[ 2 ];
	scaleStatus  = m[ 1 ];
  }
  
  return parsedLine;
}

function closeWindow( closeMessage = 'you did something wrong.' ){
  new Notification({
	title: 'Weigh Station Error',
	body: closeMessage
  }).show()
  mainWindow.close();
  log.info( 'Window closed because ' + closeMessage );
}

// Check that the PC has internet once the window is open every couple seconds
setInterval( () => isOnline().then( online => {
	  if(online !== true) {
		closeWindow( 'you have lost internet.' );
	  }
	} ), 1000
);

// Status comes straight from the scale: a line flagged ST is sent as ST with no
// extra wait. A zero reading (package removed) is always US so an empty scale is
// never reported as a stable weight.
function updateStability(){
  const isStable = scaleStatus === 'ST' && parseFloat( currentWeight ) > 0;
  const newStatus = isStable ? 'ST' : 'US';
  if(newStatus !== status) {
	monitorLog( isStable ? 'STABLE ' + currentWeight : 'UNSTABLE', isStable ? 'stable' : '' );
  }
  status = newStatus;
}

function pushToPage(){
  if(!mainWindow || !mainWindow.webContents.getURL().includes( 'tools/weighStation' )) {
	return;
  }
  let code = `if(document.getElementById("weight") !== null){
                    document.getElementById("weight").value = "${currentWeight}";
                    document.getElementById("status").innerHTML = "${status}";
                    document.getElementById("units").innerHTML = "${units}";
                    };`;
  mainWindow.webContents.executeJavaScript( code );
  
  // Only log to the monitor when what the UI shows actually changes
  const pushed = `${currentWeight} ${units} ${status}`;
  if(pushed !== lastPushed) {
	lastPushed = pushed;
	monitorLog( `-> UI  ${pushed}`, 'push', { weight: currentWeight, units, status } );
  }
}

/** Serial Port Stuff **/
async function initSerialPort(){
  log.info( "Init" );
  status = 'US';
  
  await SerialPort.list().then( ( ports, err ) => {
	if(err) {
	  monitorLog( err.message, 'error' );
	  return;
	}
	if(ports.length === 0) {
	  monitorLog( 'NO PORTS', 'error' );
	}
	
	const scalePort = ports.find( function( port ){
	  return manufacturerList.includes(port[ 'manufacturer' ]); // Manufacturer of the port is in the list of allowed
	} )
	
	if(!scalePort) {
	  // closeWindow( "Couldn't find a scale."  );
	  monitorLog( "Couldn't find a scale.", 'error' );
	  return;
	}
	
	monitorLog( 'Found scale on ' + scalePort.path );
	
	port = new SerialPort( { path: scalePort.path, baudRate: 9600 } );
	
	if(port.isOpen) {
	  log.info( 'port is open.' );
	}
	
	port.on( 'open', function(){
	  parser = port.pipe( new ReadlineParser() );
	  monitorLog( 'Port open, reading at 9600 baud' );
	  parser.on( 'data', function( data ){
		// Raw lines repeat constantly; only show them when they change
		if(data !== lastRawLine) {
		  lastRawLine = data;
		  monitorLog( 'RX  ' + String( data ).trim(), 'raw' );
		}
		currentWeight = readLine( data );
		// Update status for THIS reading before sending, so a new weight is
		// never sent alongside the previous reading's ST.
		updateStability();
		pushToPage();
	  } );
	} );
	
	port.on( 'close', function(){
	  monitorLog( 'Port has been closed.', 'error' );
	  closeWindow( 'Lost connection to scale.' );
	} );
	
	port.on( 'error', function( e ){
	  monitorLog( 'Port error: ' + (e && e.message ? e.message : e), 'error' );
	} );
  } );
}


/** BrowserWindow setup and such **/
function createWindow(){
  // Create the browser window.
  mainWindow = new BrowserWindow( windowOptions );
  createMonitorWindow();
  
  // When in development environment, open the Redux DevTools Extension and the Chrome DevTools.
  // Need to have the Chrome Extension at the location below.
  // If on MAC and have Redux DevTools installed, then it should be at this location.
  if(currentEnvironment === 'DEV') {
	BrowserWindow.addDevToolsExtension( "../../Library/Application Support/Google/Chrome/Default/Extensions/lmhkpmbekcpmknklioeibfkpmmfibljd/2.15.1_0/" );
	// Open the DevTools.
	mainWindow.webContents.openDevTools();
	mainWindow.loadURL( 'http://localhost:3000' );
  }
  else if(currentEnvironment === 'WINDEV') {
	// Open the DevTools.
	mainWindow.webContents.openDevTools();
	mainWindow.loadURL( 'http://localhost:3000' );
  }
  else {
	// and load the index.html of the app.
	mainWindow.loadURL( 'https://oms.fulfillment.app/' );
  }
  // Emitted when the window is closed.
  mainWindow.on( 'closed', function(){
	// Dereference the window object, usually you would store windows
	// in an array if your app supports multi windows, this is the time
	// when you should delete the corresponding element.
	mainWindow = null;
	// Closing the main window also closes the monitor so the app can quit
	if(monitorWindow && !monitorWindow.isDestroyed()) monitorWindow.close();
  } );
  mainWindow.webContents.on( 'did-finish-load', function(){
	initSerialPort();
  } );
}


// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.on( 'ready', function(){
  autoUpdater.checkForUpdates();
  createWindow();
} );

autoUpdater.on('update-available', () => {
  dialog.showMessageBox({
	type: 'info',
	title: 'New Update Available',
	message: 'A new version of the application is available.',
	buttons: ['Download Now']
  }, (response) => {
	if (response === 0) {
	  autoUpdater.downloadUpdate().then( r => autoUpdater.quitAndInstall() );
	}
  });
});


// Quit when all windows are closed.
app.on( 'window-all-closed', function(){
  // On OS X it is common for applications and their menu bar
  // to stay active until the user quits explicitly with Cmd + Q
  app.quit();
} );

app.on( 'activate', function(){
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if(mainWindow === null) {
	createWindow();
  }
} );

app.on( 'will-quit', function(){
  if(port && port.isOpen)
	port.close();
} );

app.on( 'quit', function(){
  if(port && port.isOpen)
	port.close();
} );
