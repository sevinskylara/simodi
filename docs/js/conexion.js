/* =====================================================================
   conexion.js · Enlace con el instrumento real (ESP32).

   Cuatro transportes, todos hablando el mismo JSON:

     WebSocket  ws://<ip>:81        · el ESP32 empuja cada muestra (recomendado)
     HTTP       GET http://<ip>/datos · la central consulta cada N segundos
     Bluetooth  BLE + notificaciones  (Web Bluetooth, Chrome/Edge)
     Serie      USB a 115200 baudios  (Web Serial, Chrome/Edge)

   Trama de una muestra (firmware SIMODI_completo, por BLE cada 5 s):
     {"serie":"URO-0001","t":123,"vol":412,"total":530,"dh":45,
      "temp":36.8,"color":"NORMAL","bat":87,"estado":"OK",
      "alarmas":["FIEBRE"],"fallas":[]}
     vol ..... mL en la bolsa (el equipo ya hizo la tara y la conversión)
     total ... mL producidos en total (no se reinicia con la tara)
     dh ...... diuresis horaria que calcula el equipo (null hasta 1 h)
     temp .... °C (null si el sensor de temperatura está en falla)
     color ... clasificación del equipo: "NORMAL" | "ANOMALO" (null = falla)
     bat ..... % de batería (null = no hay batería: equipo enchufado)
     alarmas . "BOLSA_LLENA" "OLIGURIA" (1 h < 30 mL/h) "OLIGURIA_6H" (prom. 6 h < 30 mL/h)
               "FIEBRE" "COLOR" "BATERIA"
     fallas .. "BALANZA" "TEMP" "COLOR" "BOLSA_VACIADA"
   También se aceptan tramas viejas con "peso" (g) y "rgb":[r,g,b].

   Firmware SIMODI_completo_flash (además de lo anterior):
     "arr" ....... número de encendido del equipo
     "ts" ........ hora real (epoch en s) o null
     "temp_hab" .. 1 = temperatura vesical habilitada, 0 = deshabilitada
     "bat_baja" .. true | false | null (null = sin batería)
     "buf" ....... registros guardados en la flash sin confirmar

   Registros del buffer local (flash del ESP32), uno por línea:
     {"serie":"URO-0001","hist":1,"seq":57,"ev":0,"arr":2,"t":3420,"ts":null,
      "vol":380,"total":498,"dh":42,"temp":36.9,"temp_hab":1,...}
   No son el estado actual: se guardan en el historial (ordenados por hora)
   pero no cambian alarmas ni el estado del equipo. Se descartan repetidos
   por "seq" y se confirman escribiendo "ACK:<seq>" en la característica.

   Comandos que la central escribe en el equipo (Bluetooth):
     "HORA:<epoch>" al conectarse | "ACK:<seq>" | "TEMP:1" / "TEMP:0"

   Trama de recuperación vieja (equipo con WebSocket):
     {"serie":"URO-0001","lote":[{...},{...},...]}

   Resiliencia: reconexión con espera exponencial, muestras marcadas como
   "reconstruidas" y persistencia inmediata de todo lo que llega.
   ===================================================================== */

var Conexion = (function () {

  var st = {
    activo: false,
    tipo: null,
    estado: 'desconectado',     // desconectado | conectando | conectado | error
    detalle: '',
    intentos: 0,
    recibidas: 0,
    recuperadas: 0,
    ultimoMensaje: null,
    serieVista: null
  };

  var ws = null, timerHttp = null, timerReintento = null;
  var bleServidor = null, bleCarac = null;
  var puertoSerie = null, lectorSerie = null, cerrandoSerie = false;
  var parcial = '';
  var oyentes = [];

  function avisar() { oyentes.forEach(function (f) { f(estado()); }); }
  function alCambiar(f) { oyentes.push(f); }
  function estado() { return Object.assign({}, st); }

  function log(texto, tipo) {
    Modelo.registrarEvento(null, tipo || 'enlace', texto);
  }

  /* ===================== Normalización de la trama ==================== */

  function normalizar(obj) {
    if (!obj || typeof obj !== 'object') return null;
    var peso = primero(obj, ['peso', 'peso_g', 'pesoG', 'masa', 'w']);
    var vol  = primero(obj, ['vol', 'volumen', 'vol_ml', 'volMl']);
    if (peso === null && vol === null) return null;

    // Color: el firmware manda su clasificación ("NORMAL" / "ANOMALO").
    // Se guarda como el RGB representativo de esa categoría, así el resto
    // de la central (gráficos, historial, PDF) sigue funcionando igual.
    // null = sensor en falla → se muestra "—" y aparece la falla técnica.
    var rgb = null;
    if (typeof obj.color === 'string') {
      var cat = U.categoriaColor(obj.color);
      if (cat) rgb = U.hexARgb(cat.hex);
    } else if (obj.rgb) rgb = obj.rgb;
    else if (obj.r !== undefined) rgb = [obj.r, obj.g, obj.b];
    else if (Array.isArray(obj.color) && obj.color.length === 3) rgb = obj.color;

    var t = primero(obj, ['t', 'ts', 'tiempo', 'time']);
    if (obj._tMs !== undefined) t = obj._tMs;    // registro del buffer: hora ya calculada
    else if (t === null) t = Date.now();
    else if (t < 1e12) t = t * 1000;             // llegó en segundos
    // Un ESP32 sin RTC manda milisegundos desde el arranque: se reancla al reloj de la PC.
    if (t < 1e12) t = Date.now();

    // Fuente de alimentación: el firmware puede mandar "fuente":"red"/"bateria"
    // o, más simple, un booleano "enchufado"/"plugged". Si no manda nada, se
    // conserva la última fuente conocida del dispositivo (ver Modelo.ingresarMuestra).
    var fuenteRaw = primero(obj, ['fuente', 'fuente_alim', 'power']);
    var enchufado = primero(obj, ['enchufado', 'plugged', 'usb']);
    var fuente = fuenteRaw !== null ? String(fuenteRaw)
      : (enchufado !== null ? (enchufado ? 'red' : 'bateria') : undefined);

    // "bat":null = el equipo no tiene batería conectada (está enchufado).
    var batRaw = primero(obj, ['bat', 'bateria', 'battery']);
    // Firmware nuevo: "bat_baja": true | false | null (null = sin batería).
    var sinBateria = (('bat' in obj) && obj.bat === null) ||
                     (('bat_baja' in obj) && obj.bat_baja === null);
    if (sinBateria) fuente = 'red';

    var temp = primero(obj, ['temp', 'temp_c', 'tempC', 'temperatura']);
    var dh = primero(obj, ['dh', 'diuresis_h']);
    var total = primero(obj, ['total', 'vol_total']);

    return {
      serie: obj.serie || obj.id || obj.dev || st.serieVista || 'URO-REAL',
      t: t,
      pesoG: peso === null ? undefined : Number(peso),
      volMl: vol === null ? undefined : Number(vol),
      // Sin sensor de temperatura (o en falla) llega null: se muestra "—".
      tempC: temp === null ? null : Number(temp),
      rgb: rgb ? rgb.map(Number) : null,
      bat: batRaw === null ? undefined : Number(batRaw),
      sinBateria: sinBateria,
      rssi: Number(primero(obj, ['rssi', 'senal']) === null ? -60 : primero(obj, ['rssi', 'senal'])),
      fuente: fuente,
      equipo: {
        dh: dh === null ? null : Number(dh),
        total: total === null ? null : Number(total),
        estado: obj.estado || null,
        // Temperatura vesical habilitada en el equipo (si no lo manda: sí)
        tempHab: !(obj.temp_hab === 0 || obj.temp_hab === false),
        alarmas: Array.isArray(obj.alarmas) ? obj.alarmas.map(String) : [],
        fallas: Array.isArray(obj.fallas) ? obj.fallas.map(String) : [],
        // Reconocidas con ALARMA en el equipo y pausa de audio restante (s)
        rec: Array.isArray(obj.rec) ? obj.rec.map(String) : [],
        pausa: Number(obj.pausa) || 0
      },
      origen: 'enlace'
    };
  }
  function primero(o, claves) {
    for (var i = 0; i < claves.length; i++) {
      if (o[claves[i]] !== undefined && o[claves[i]] !== null) return o[claves[i]];
    }
    return null;
  }

  /* Busca el dispositivo por número de serie; si es nuevo, lo da de alta. */
  function dispositivoDe(serie) {
    var d = Modelo.buscarPorSerie(serie);
    if (!d) {
      d = Modelo.crearDispositivo({ tipo: 'real', serie: serie });
      log('Nuevo dispositivo detectado: ' + serie, 'alta');
      // Si hay una cama libre, se sugiere sola (queda pendiente de vincular paciente).
      var libre = Modelo.estado.camas.filter(function (c) { return !c.dispositivoId; })[0];
      if (libre) {
        libre.dispositivoId = d.id;
        log('Asignado ' + serie + ' a ' + libre.etiqueta + ' (falta vincular paciente)', 'asignacion');
      }
    }
    if (d.tipo !== 'real') d.tipo = 'real';
    return d;
  }

  /* ================== Buffer local del equipo (flash) ==================
     El ESP32 no tiene reloj de hora real. Cada registro trae:
       ts  = hora real si el equipo ya la conocía (la central se la manda
             con "HORA:<epoch>" al conectarse)
       arr = número de encendido, t = segundos desde ese encendido
     Si no trae ts, se ubica con la última muestra en vivo del mismo
     encendido ("ancla"). Si es de un encendido anterior, se supone que ese
     encendido terminó cuando empezó el siguiente (hora aproximada). */
  var anclas = {};       // serie -> { arr, t (s del equipo), ms (reloj de la PC) }
  var pendientes = {};   // serie -> registros que esperan un ancla
  var histTanda = 0, timerTanda = null;

  function recibirHistorial(obj) {
    var serie = obj.serie || st.serieVista || 'URO-REAL';
    var seq = Number(obj.seq) || 0;
    if (seq) programarAck(seq);                  // se confirma aunque ya estuviera
    var d = dispositivoDe(serie);
    if (seq && d.ultimoSeq && seq <= d.ultimoSeq) return;   // repetido
    if (seq) d.ultimoSeq = seq;

    var ms = horaDeRegistro(serie, obj);
    if (ms === null) {                           // todavía no se sabe la hora
      (pendientes[serie] = pendientes[serie] || []).push(obj);
      return;
    }
    ingresarHist(d, obj, ms, false);
  }

  function horaDeRegistro(serie, o) {
    if (o.ts) return o.ts * 1000;
    var a = anclas[serie];
    if (a && o.arr === a.arr) return a.ms - (a.t - o.t) * 1000;
    return null;
  }

  function ingresarHist(d, o, ms, aprox) {
    o._tMs = ms;
    var l = normalizar(o);
    if (!l) return;
    l.origen = 'buffer';
    l.horaAprox = !!aprox;
    Modelo.ingresarMuestra(d.id, l);
    st.recuperadas++;
    histTanda++;
    clearTimeout(timerTanda);
    timerTanda = setTimeout(function () {
      if (histTanda) log(histTanda + ' registros recuperados de la memoria de ' + d.serie, 'enlace');
      histTanda = 0;
      avisar();
    }, 3000);
  }

  /* Se llama con cada muestra en vivo: ubica los registros que esperaban */
  function vaciarPendientes(serie) {
    var lista = pendientes[serie], a = anclas[serie];
    if (!lista || !lista.length || !a) return;
    pendientes[serie] = [];
    var d = dispositivoDe(serie);

    var grupos = {};
    lista.forEach(function (o) { (grupos[o.arr] = grupos[o.arr] || []).push(o); });
    var arrs = Object.keys(grupos).map(Number).sort(function (x, y) { return y - x; });
    var inicioSiguiente = a.ms - a.t * 1000;     // cuándo arrancó el encendido actual

    var ubicados = [];                           // [registro, hora, aproximada]
    arrs.forEach(function (arr) {
      var regs = grupos[arr];
      if (arr === a.arr) {
        regs.forEach(function (o) { ubicados.push([o, a.ms - (a.t - o.t) * 1000, false]); });
        return;
      }
      var tMax = Math.max.apply(null, regs.map(function (o) { return o.t; }));
      regs.forEach(function (o) { ubicados.push([o, inicioSiguiente - (tMax - o.t) * 1000, true]); });
      inicioSiguiente -= tMax * 1000;
      log(regs.length + ' registros de ' + d.serie + ' son de antes de un reinicio del equipo: ' +
          'hora aproximada (no se sabe cuánto duró el corte)', 'enlace');
    });
    // Se cargan del más viejo al más nuevo para que el acumulado quede bien
    ubicados.sort(function (x, y) { return x[1] - y[1]; });
    ubicados.forEach(function (u) { ingresarHist(d, u[0], u[1], u[2]); });
  }

  /* ================ Comandos hacia el equipo (Bluetooth) ================ */
  var colaEscritura = Promise.resolve();
  var ackMax = 0, ackEnviado = 0, timerAck = null;

  function enviarComando(texto) {
    if (!bleCarac || st.tipo !== 'bluetooth' || st.estado !== 'conectado') return Promise.resolve(false);
    var car = bleCarac;
    var datos = new TextEncoder().encode(texto);
    // Web Bluetooth no admite dos escrituras a la vez: se encolan
    colaEscritura = colaEscritura.then(function () {
      var p = car.writeValueWithResponse ? car.writeValueWithResponse(datos) : car.writeValue(datos);
      return p.then(function () { return true; },
                    function (e) { console.warn('BLE: no se pudo enviar ' + texto, e); return false; });
    });
    return colaEscritura;
  }

  /* Confirma lo recibido; junta los ACK (uno cada 0,4 s como mucho) */
  function programarAck(seq) {
    if (seq > ackMax) ackMax = seq;
    if (timerAck) return;
    timerAck = setTimeout(function () {
      timerAck = null;
      if (ackMax <= ackEnviado) return;
      var s = ackMax;
      enviarComando('ACK:' + s).then(function (ok) {
        if (ok && s > ackEnviado) ackEnviado = s;
        else if (!ok) programarAck(s);           // reintenta
      });
    }, 400);
  }

  /* Habilitar / deshabilitar la temperatura vesical del equipo conectado */
  function puedeEnviar(serie) {
    return !!bleCarac && st.tipo === 'bluetooth' && st.estado === 'conectado' &&
           (!st.serieVista || st.serieVista === serie);
  }
  function setTemperatura(serie, habilitar) {
    if (!puedeEnviar(serie)) return Promise.resolve(false);
    return enviarComando(habilitar ? 'TEMP:1' : 'TEMP:0');
  }

  /* Punto de entrada único: todo lo que llega por cualquier transporte. */
  function recibir(texto) {
    var obj;
    try { obj = JSON.parse(texto); } catch (e) { return; }

    if (obj.hist) { recibirHistorial(obj); return; }

    var lote = obj.lote || obj.buffer || obj.muestras;
    if (Array.isArray(lote)) {
      var n = 0;
      lote.forEach(function (o) {
        if (!o.serie && obj.serie) o.serie = obj.serie;
        var l = normalizar(o);
        if (!l) return;
        l.origen = 'buffer';
        var d = dispositivoDe(l.serie);
        Modelo.ingresarMuestra(d.id, l);
        n++;
      });
      st.recuperadas += n;
      if (n) log(n + ' muestras recuperadas del búfer del equipo', 'enlace');
      st.ultimoMensaje = Date.now();
      avisar();
      return;
    }

    var lectura = normalizar(obj);
    if (!lectura) return;
    var disp = dispositivoDe(lectura.serie);
    st.serieVista = lectura.serie;
    if (obj.arr !== undefined && typeof obj.t === 'number') {
      anclas[lectura.serie] = { arr: obj.arr, t: obj.t, ms: Date.now() };
    }
    st.recibidas++;
    st.ultimoMensaje = Date.now();
    disp.estado = 'en-linea';
    Modelo.ingresarMuestra(disp.id, lectura);
    vaciarPendientes(lectura.serie);
  }

  /* Reensambla líneas: BLE y serie parten el JSON en trozos. */
  function recibirTrozo(texto) {
    parcial += texto;
    var partes = parcial.split(/[\r\n]+/);
    parcial = partes.pop();
    partes.forEach(function (p) { if (p.trim()) recibir(p.trim()); });
    if (parcial.length > 4000) parcial = '';       // basura: se descarta
  }

  /* ======================= Reconexión automática ===================== */

  function programarReintento() {
    if (!st.activo) return;
    clearTimeout(timerReintento);
    var cfg = Modelo.estado.enlace;
    var espera = Math.min(cfg.reintentoMaxMs, cfg.reintentoBaseMs * Math.pow(1.7, st.intentos));
    st.intentos++;
    st.detalle = 'Reintentando en ' + Math.round(espera / 1000) + ' s (intento ' + st.intentos + ')';
    avisar();
    timerReintento = setTimeout(function () { abrir(st.tipo); }, espera);
  }

  /* ============================ Transportes ========================== */

  function abrirWebSocket() {
    var url = Modelo.estado.enlace.urlWebSocket;
    st.estado = 'conectando'; st.detalle = url; avisar();
    try { ws = new WebSocket(url); } catch (e) { st.estado = 'error'; st.detalle = e.message; programarReintento(); return; }

    ws.onopen = function () {
      st.estado = 'conectado'; st.intentos = 0; st.detalle = url;
      log('Enlace WebSocket establecido con ' + url);
      // Se le pide al equipo lo que haya guardado mientras no había central.
      try { ws.send(JSON.stringify({ cmd: 'buffer' })); } catch (e) { }
      avisar();
    };
    ws.onmessage = function (ev) { recibirTrozo(String(ev.data) + '\n'); };
    ws.onerror = function () { st.estado = 'error'; st.detalle = 'Error de WebSocket'; avisar(); };
    ws.onclose = function () {
      if (!st.activo) { st.estado = 'desconectado'; avisar(); return; }
      st.estado = 'error'; st.detalle = 'Conexión cerrada';
      marcarSinSenal();
      programarReintento();
    };
  }

  function abrirHttp() {
    var cfg = Modelo.estado.enlace;
    st.estado = 'conectando'; st.detalle = cfg.urlHttp; avisar();

    function sondear() {
      fetch(cfg.urlHttp, { cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
        .then(function (txt) {
          if (st.estado !== 'conectado') {
            st.estado = 'conectado'; st.intentos = 0;
            log('Enlace HTTP establecido con ' + cfg.urlHttp);
          }
          st.detalle = cfg.urlHttp;
          recibirTrozo(txt + '\n');
          avisar();
        })
        .catch(function (e) {
          st.estado = 'error'; st.detalle = e.message;
          marcarSinSenal(); avisar();
        });
    }
    clearInterval(timerHttp);
    timerHttp = setInterval(sondear, cfg.periodoHttpMs);
    sondear();
  }

  function abrirBluetooth() {
    if (!navigator.bluetooth) {
      st.estado = 'error';
      st.detalle = 'Este navegador no expone Web Bluetooth. Usá Chrome/Edge y abrí la central desde http://localhost.';
      avisar(); return;
    }
    var cfg = Modelo.estado.enlace;
    st.estado = 'conectando'; st.detalle = 'Elegí el equipo en el diálogo del navegador'; avisar();

    navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: cfg.bleNombrePrefijo }],
      optionalServices: [cfg.bleServicio]
    })
      .then(function (dev) {
        dev.addEventListener('gattserverdisconnected', function () {
          if (!st.activo) return;
          st.estado = 'error'; st.detalle = 'BLE desconectado';
          marcarSinSenal(); programarReintento();
        });
        return dev.gatt.connect();
      })
      .then(function (srv) { bleServidor = srv; return srv.getPrimaryService(cfg.bleServicio); })
      .then(function (svc) { return svc.getCharacteristic(cfg.bleCaracteristica); })
      .then(function (car) {
        bleCarac = car;
        car.addEventListener('characteristicvaluechanged', function (ev) {
          recibirTrozo(new TextDecoder().decode(ev.target.value));
        });
        return car.startNotifications();
      })
      .then(function () {
        st.estado = 'conectado'; st.intentos = 0; st.detalle = 'BLE · notificaciones activas';
        st.recibidas = 0; st.recuperadas = 0;      // los contadores son de esta conexión
        log('Enlace Bluetooth establecido'); avisar();
        // El equipo no tiene reloj: se le manda la hora para fechar su memoria
        ackMax = 0; ackEnviado = 0;
        enviarComando('HORA:' + Math.floor(Date.now() / 1000));
      })
      .catch(function (e) {
        st.estado = 'error'; st.detalle = e.message || 'No se pudo emparejar'; avisar();
      });
  }

  function abrirSerie() {
    if (!navigator.serial) {
      st.estado = 'error';
      st.detalle = 'Este navegador no expone Web Serial. Usá Chrome/Edge desde http://localhost.';
      avisar(); return;
    }
    st.estado = 'conectando'; st.detalle = 'Elegí el puerto del ESP32'; avisar();
    cerrandoSerie = false;

    navigator.serial.requestPort()
      .then(function (p) { puertoSerie = p; return p.open({ baudRate: 115200 }); })
      .then(function () {
        st.estado = 'conectado'; st.intentos = 0; st.detalle = 'USB · 115200 baudios';
        st.recibidas = 0; st.recuperadas = 0;
        log('Enlace serie establecido'); avisar();
        var dec = new TextDecoderStream();
        puertoSerie.readable.pipeTo(dec.writable).catch(function () { });
        lectorSerie = dec.readable.getReader();
        (function leer() {
          lectorSerie.read().then(function (r) {
            if (r.done || cerrandoSerie) return;
            recibirTrozo(r.value);
            leer();
          }).catch(function () {
            if (!st.activo) return;
            st.estado = 'error'; st.detalle = 'Lectura serie interrumpida';
            marcarSinSenal(); avisar();
          });
        })();
      })
      .catch(function (e) {
        st.estado = 'error'; st.detalle = e.message || 'No se pudo abrir el puerto'; avisar();
      });
  }

  /* Marca como "sin señal" a los equipos reales: la pantalla sigue mostrando
     el último dato válido, que es lo que la enfermera necesita ver. */
  function marcarSinSenal() {
    Object.keys(Modelo.estado.dispositivos).forEach(function (k) {
      var d = Modelo.estado.dispositivos[k];
      if (d.tipo === 'real') d.estado = 'sin-senal';
    });
  }

  /* ============================== API =============================== */

  function abrir(tipo) {
    cerrarTransporte();
    st.tipo = tipo || Modelo.estado.enlace.tipo;
    st.activo = true;
    parcial = '';
    if (st.tipo === 'websocket') abrirWebSocket();
    else if (st.tipo === 'http') abrirHttp();
    else if (st.tipo === 'bluetooth') abrirBluetooth();
    else if (st.tipo === 'serie') abrirSerie();
    else { st.estado = 'desconectado'; st.detalle = 'Carga manual'; avisar(); }
  }

  function cerrarTransporte() {
    clearTimeout(timerReintento);
    clearInterval(timerHttp);
    if (ws) { try { ws.onclose = null; ws.close(); } catch (e) { } ws = null; }
    if (bleServidor) { try { bleServidor.disconnect(); } catch (e) { } bleServidor = null; bleCarac = null; }
    if (lectorSerie) { cerrandoSerie = true; try { lectorSerie.cancel(); } catch (e) { } lectorSerie = null; }
    if (puertoSerie) { try { puertoSerie.close(); } catch (e) { } puertoSerie = null; }
  }

  function desconectar() {
    st.activo = false;
    cerrarTransporte();
    st.estado = 'desconectado'; st.detalle = ''; st.intentos = 0;
    marcarSinSenal();
    log('Enlace cerrado por el operador');
    avisar();
  }

  /* Plan B durante la defensa: si el equipo falla, se carga a mano. */
  function cargaManual(dispId, datos) {
    var med = Modelo.estado.medicion;
    var pesoG = datos.pesoG !== undefined
      ? datos.pesoG
      : med.taraBolsaG + datos.volMl * med.densidadOrina;
    var m = Modelo.ingresarMuestra(dispId, {
      t: Date.now(), pesoG: pesoG, tempC: datos.tempC,
      rgb: datos.rgb, bat: datos.bat === undefined ? 100 : datos.bat,
      rssi: -50, origen: 'manual'
    });
    var d = Modelo.estado.dispositivos[dispId];
    if (d) d.estado = 'en-linea';
    var c = Modelo.camaDeDispositivo(dispId);
    Modelo.registrarEvento(c ? c.id : null, 'manual', 'Medición cargada a mano', dispId);
    return m;
  }

  return {
    abrir: abrir, desconectar: desconectar, estado: estado, alCambiar: alCambiar,
    cargaManual: cargaManual, recibir: recibir,
    setTemperatura: setTemperatura, puedeEnviar: puedeEnviar
  };
})();
