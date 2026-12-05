/* =====================================================================
   modelo.js · Estado de la central y cálculo de las métricas clínicas.

   Cadena de medida:
        celda de carga → masa (g) → volumen (mL) → volumen acumulado (mL)
                                                 → tasa de diuresis (mL/h)
                                                 → diuresis indexada (mL/kg/h)

   El volumen acumulado es MONÓTONO: si la bolsa se vacía, el salto negativo
   se descarta y se anota como evento de vaciado, de modo que las tasas nunca
   se calculan sobre un escalón artificial.
   ===================================================================== */

var Modelo = (function () {

  var E = {
    modo: 'piloto',
    mostrarPilotoEnReal: true,
    tema: 'oscuro',
    velocidad: 1,
    silenciado: false,
    camas: [],
    pacientes: {},
    dispositivos: {},
    eventos: [],
    reconocidas: {},
    enlace: null,
    medicion: null
  };

  /* ===================== Inicialización / semilla ===================== */

  function inicializar() {
    var guardado = Almacen.cargar();
    if (guardado) {
      E.modo = guardado.modo || 'piloto';
      E.mostrarPilotoEnReal = guardado.mostrarPilotoEnReal !== false;
      E.tema = guardado.tema || 'oscuro';
      E.velocidad = guardado.velocidad || 1;
      E.silenciado = !!guardado.silenciado;
      E.camas = guardado.camas || [];
      E.pacientes = guardado.pacientes || {};
      E.dispositivos = guardado.dispositivos || {};
      E.eventos = guardado.eventos || [];
      E.reconocidas = guardado.reconocidas || {};
      E.enlace = Object.assign({}, CFG.enlace, guardado.enlace || {});
      E.medicion = Object.assign({}, CFG.medicion, guardado.medicion || {});
      Object.keys(E.dispositivos).forEach(function (k) {
        var d = E.dispositivos[k];
        d.muestras = d.muestras || [];
        d.eventos = d.eventos || [];
        d.reloj = d.muestras.length ? d.muestras[d.muestras.length - 1].t : Date.now();
      });
      deduplicarPacientes();
      return false; // no es la primera vez
    }
    E.enlace = Object.assign({}, CFG.enlace);
    E.medicion = Object.assign({}, CFG.medicion);
    sembrar();
    return true;
  }

  /* Sala de ejemplo: 5 camas ocupadas con escenarios distintos + 1 libre. */
  function sembrar() {
    var siembra = [
      { cama:'A1', nombre:'Ramírez, Elena',   hc:'HC-40218', edad:68, sexo:'F', pesoKg:62, escenario:'oliguria_lra',  dx:'Shock séptico de foco abdominal' },
      { cama:'A2', nombre:'Sosa, Martín',     hc:'HC-40233', edad:54, sexo:'M', pesoKg:88, escenario:'normal',        dx:'Post-operatorio de cirugía cardíaca' },
      { cama:'A3', nombre:'Quiroga, Beatriz', hc:'HC-40190', edad:77, sexo:'F', pesoKg:55, escenario:'sepsis',        dx:'Neumonía grave de la comunidad' },
      { cama:'A4', nombre:'Ledesma, Hugo',    hc:'HC-40251', edad:41, sexo:'M', pesoKg:79, escenario:'poliuria',      dx:'TEC grave · sospecha de diabetes insípida' },
      { cama:'A5', nombre:'Pereyra, Nadia',   hc:'HC-40260', edad:33, sexo:'F', pesoKg:61, escenario:'hematuria',     dx:'Post-RTU vesical' }
    ];

    E.camas = CFG.camasIniciales.map(function (c) {
      return { id: c.id, etiqueta: c.etiqueta, pacienteId: null, dispositivoId: null };
    });

    siembra.forEach(function (s, i) {
      var p = {
        id: U.id('pac'), nombre: s.nombre, hc: s.hc, edad: s.edad, sexo: s.sexo,
        pesoKg: s.pesoKg, dx: s.dx, ingreso: Date.now() - (8 + i) * 3600000,
        objetivoMlKgH: 0.5, notas: ''
      };
      E.pacientes[p.id] = p;

      var d = crearDispositivo({ tipo: 'sim', escenario: s.escenario });
      var cama = buscarCama(s.cama);
      cama.pacienteId = p.id;
      cama.dispositivoId = d.id;

      // Batería inicial distinta por equipo, para que la sala de ejemplo no
      // muestre todos los dispositivos con el mismo nivel de carga.
      d.bat = Math.round(35 + Math.random() * 65);

      // Se rellenan 26 h de historial para que la central "ya venga andando"
      // y para que las tres ventanas de tendencias (6/12/24 h) muestren datos distintos.
      Simulador.precargar(d, p, 26);
    });

    registrarEvento(null, 'sistema', 'Central iniciada · sala de ejemplo cargada');
  }

  /* ========================== Altas y bajas ========================== */

  var contadorSerie = 1;
  function crearDispositivo(op) {
    op = op || {};
    var serie = op.serie || ('URO-' + String(1000 + (contadorSerie++)).slice(-4));
    while (buscarPorSerie(serie) && !op.serie) serie = 'URO-' + String(1000 + (contadorSerie++)).slice(-4);
    var d = {
      id: U.id('dsp'),
      serie: serie,
      tipo: op.tipo || 'real',          // 'sim' | 'real'
      escenario: op.escenario || 'normal',
      inicioEscenario: Date.now(),
      estado: op.tipo === 'sim' ? 'en-linea' : 'sin-senal',
      bat: 100, rssi: -55,
      fuente: 'bateria',                // 'bateria' | 'red' (toma eléctrica / enchufado)
      volTotalMl: 0,                    // acumulado monótono desde el alta
      tara: E.medicion.taraBolsaG,
      ultimoDato: null,
      vaciados: 0,
      reloj: Date.now(),
      muestras: [],
      eventos: []
    };
    E.dispositivos[d.id] = d;
    if (typeof Nube !== 'undefined' && Nube.activo()) Nube.guardarDispositivoMeta(d);
    return d;
  }

  function buscarPorSerie(serie) {
    var k, ks = Object.keys(E.dispositivos);
    for (k = 0; k < ks.length; k++) if (E.dispositivos[ks[k]].serie === serie) return E.dispositivos[ks[k]];
    return null;
  }
  function buscarCama(id) {
    for (var i = 0; i < E.camas.length; i++) if (E.camas[i].id === id) return E.camas[i];
    return null;
  }
  function camaDeDispositivo(dispId) {
    for (var i = 0; i < E.camas.length; i++) if (E.camas[i].dispositivoId === dispId) return E.camas[i];
    return null;
  }
  function dispositivosLibres() {
    var usados = {};
    E.camas.forEach(function (c) { if (c.dispositivoId) usados[c.dispositivoId] = 1; });
    return Object.keys(E.dispositivos).map(function (k) { return E.dispositivos[k]; })
      .filter(function (d) { return !usados[d.id]; });
  }
  function camasLibres() {
    return E.camas.filter(function (c) { return !c.pacienteId && !c.dispositivoId; });
  }

  function eliminarCama(id) {
    E.camas = E.camas.filter(function (c) { return c.id !== id; });
  }

  function asignar(camaId, pacienteId, dispositivoId, operador) {
    var cama = buscarCama(camaId);
    if (!cama) return;
    // Un dispositivo no puede estar en dos camas a la vez.
    if (dispositivoId) {
      E.camas.forEach(function (c) {
        if (c.id !== camaId && c.dispositivoId === dispositivoId) {
          c.dispositivoId = null;
          registrarEvento(c.id, 'asignacion', 'Dispositivo retirado de ' + c.etiqueta, null, operador);
          sincronizarCama(c);
        }
      });
    }
    cama.pacienteId = pacienteId || null;
    cama.dispositivoId = dispositivoId || null;
    var p = pacienteId ? E.pacientes[pacienteId] : null;
    var d = dispositivoId ? E.dispositivos[dispositivoId] : null;
    registrarEvento(camaId, 'asignacion',
      p ? ('Vinculado ' + p.nombre + (d ? ' ↔ ' + d.serie : '')) : 'Cama liberada', null, operador);
    if (d) historialParaPaciente(d, pacienteId, camaId, operador);
    sincronizarCama(cama);
  }

  /* Cada paciente arranca con el historial del equipo vacío: así no se le
     adjudica orina de otro paciente ni de pruebas anteriores. Solo para
     equipos reales (los piloto traen su historial simulado). El traslado
     no reinicia nada porque el paciente sigue siendo el mismo. */
  function historialParaPaciente(d, pacienteId, camaId, operador) {
    if (!d || d.tipo !== 'real' || !pacienteId) return;
    if (d.pacienteActual === pacienteId) return;
    var habiaDatos = d.muestras && d.muestras.length;
    reiniciarDispositivo(d.id);
    d.pacienteActual = pacienteId;
    if (habiaDatos) {
      registrarEvento(camaId, 'sistema',
        'Historial de ' + d.serie + ' reiniciado para el nuevo paciente', null, operador);
    }
  }

  /* Botón "Reiniciar historial del dispositivo" de la ficha de la cama. */
  function reiniciarHistorial(camaId, operador) {
    var cama = buscarCama(camaId);
    if (!cama || !cama.dispositivoId) return false;
    var d = E.dispositivos[cama.dispositivoId];
    if (!d) return false;
    reiniciarDispositivo(d.id);
    registrarEvento(camaId, 'sistema', 'Historial de ' + d.serie + ' reiniciado manualmente', null, operador);
    return true;
  }

  /* Mueve al paciente (con su dispositivo, historial y registros) de una
     cama a otra que esté libre. La cama de origen queda disponible. */
  function trasladarPaciente(origenId, destinoId, operador) {
    var origen = buscarCama(origenId), destino = buscarCama(destinoId);
    if (!origen || !destino) return false;
    if (!origen.pacienteId) return false;
    if (destino.pacienteId || destino.dispositivoId) return false;

    var pacienteId = origen.pacienteId, dispositivoId = origen.dispositivoId;
    var p = pacienteId ? E.pacientes[pacienteId] : null;

    origen.pacienteId = null; origen.dispositivoId = null;
    destino.pacienteId = pacienteId; destino.dispositivoId = dispositivoId;

    var nombre = p ? p.nombre : 'Paciente';
    registrarEvento(origenId, 'traslado', nombre + ' trasladado/a a ' + destino.etiqueta, null, operador);
    registrarEvento(destinoId, 'traslado', nombre + ' trasladado/a desde ' + origen.etiqueta, dispositivoId, operador);
    sincronizarCama(origen);
    sincronizarCama(destino);
    return true;
  }

  /* ===================== Pacientes sin duplicados ===================== */
  /* La historia clínica (HC) identifica al paciente. Dos fichas con la misma
     HC y el mismo nombre son el mismo paciente cargado dos veces. */
  var aliasPaciente = {};   // id duplicado -> id que se conserva

  function normHc(hc) { return String(hc || '').trim().toUpperCase().replace(/\s+/g, ''); }
  function normNombre(n) {
    return String(n || '').trim().toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
  }

  function pacientePorHc(hc) {
    var h = normHc(hc);
    if (!h) return null;
    var ks = Object.keys(E.pacientes);
    for (var i = 0; i < ks.length; i++) if (normHc(E.pacientes[ks[i]].hc) === h) return E.pacientes[ks[i]];
    return null;
  }

  function idPaciente(id) { return (id && aliasPaciente[id]) || id; }

  /* Une las fichas repetidas: se conserva la que está en una cama (o la más
     vieja) y las camas/equipos que apuntaban a la copia pasan a la que queda. */
  function deduplicarPacientes() {
    var enCama = {};
    E.camas.forEach(function (c) { if (c.pacienteId) enCama[c.pacienteId] = 1; });
    var grupos = {};
    Object.keys(E.pacientes).forEach(function (k) {
      var p = E.pacientes[k];
      var h = normHc(p.hc);
      if (!h) return;
      var clave = h + '|' + normNombre(p.nombre);
      (grupos[clave] = grupos[clave] || []).push(p);
    });
    var unidos = 0;
    Object.keys(grupos).forEach(function (clave) {
      var g = grupos[clave];
      if (g.length < 2) return;
      g.sort(function (a, b) {
        if (!!enCama[b.id] !== !!enCama[a.id]) return enCama[b.id] ? 1 : -1;
        return (a.ingreso || 0) - (b.ingreso || 0);
      });
      var queda = g[0];
      g.slice(1).forEach(function (dup) {
        aliasPaciente[dup.id] = queda.id;
        E.camas.forEach(function (c) { if (c.pacienteId === dup.id) c.pacienteId = queda.id; });
        Object.keys(E.dispositivos).forEach(function (k) {
          if (E.dispositivos[k].pacienteActual === dup.id) E.dispositivos[k].pacienteActual = queda.id;
        });
        delete E.pacientes[dup.id];
        unidos++;
      });
    });
    return unidos;
  }

  /* Alta de paciente. Si ya existe la misma HC con el mismo nombre, devuelve
     la ficha existente en vez de crear otra. */
  function altaPaciente(datos) {
    var existente = datos && pacientePorHc(datos.hc);
    if (existente && normNombre(existente.nombre) === normNombre(datos.nombre)) return existente;
    var p = Object.assign({
      id: U.id('pac'), nombre: '', hc: '', edad: null, sexo: '-', pesoKg: 70,
      dx: '', ingreso: Date.now(), objetivoMlKgH: 0.5, notas: ''
    }, datos);
    E.pacientes[p.id] = p;
    if (typeof Nube !== 'undefined' && Nube.activo()) Nube.guardarPaciente(p);
    return p;
  }

  /* --- espejo hacia la base compartida (no-op si Nube no está activa) --- */
  function sincronizarCama(cama) {
    if (typeof Nube !== 'undefined' && Nube.activo()) Nube.guardarCama(cama);
  }

  /* Al dar de alta / cambiar de paciente se reinicia el acumulado del equipo. */
  function reiniciarDispositivo(dispId) {
    var d = E.dispositivos[dispId];
    if (!d) return;
    d.volTotalMl = 0; d.vaciados = 0; d.muestras = []; d.eventos = [];
    d.inicioEscenario = Date.now(); d.reloj = Date.now();
  }

  /* ======================= Ingreso de muestras ======================= */

  /* lectura: { t, pesoG | volMl, tempC, rgb:[r,g,b], bat, sinBateria, rssi, equipo, origen } */
  function ingresarMuestra(dispId, lectura) {
    var d = E.dispositivos[dispId];
    if (!d) return null;

    var tara = (d.tara !== undefined && d.tara !== null) ? d.tara : E.medicion.taraBolsaG;
    var volMl;
    if (lectura.volMl !== undefined && lectura.volMl !== null && !isNaN(lectura.volMl)) {
      // El firmware ya manda mL en la bolsa (tara y densidad hechas en el equipo).
      volMl = Math.max(0, lectura.volMl);
      if (lectura.pesoG === undefined || lectura.pesoG === null || isNaN(lectura.pesoG)) {
        lectura.pesoG = tara + volMl * E.medicion.densidadOrina;   // solo informativo
      }
    } else {
      volMl = Math.max(0, (lectura.pesoG - tara) / E.medicion.densidadOrina);
    }
    var prev = d.muestras.length ? d.muestras[d.muestras.length - 1] : null;

    // Registro del buffer del equipo más viejo que lo último que hay: se
    // intercala en el historial sin tocar el acumulado ni el estado actual.
    var tLect = lectura.t || Date.now();
    var viejo = lectura.origen === 'buffer' && prev && tLect < prev.t;
    var volTotalViejo = 0;
    if (viejo) {
      var ant = null;
      for (var k = d.muestras.length - 1; k >= 0; k--) {
        if (d.muestras[k].t <= tLect) { ant = d.muestras[k]; break; }
      }
      if (ant) {
        var dv = volMl - ant.volMl;
        volTotalViejo = ant.volTotalMl + (dv > 0 ? dv : 0);
      } else {
        volTotalViejo = d.muestras[0].volTotalMl || 0;
      }
    }

    if (prev && !viejo) {
      var delta = volMl - prev.volMl;
      if (delta < -40) {
        // Caída brusca de peso: se vació la bolsa o se cambió el colector.
        d.vaciados++;
        registrarEvento(camaId(d), 'vaciado',
          'Vaciado de bolsa detectado (' + U.num(prev.volMl, 0) + ' mL)', d.id);
        delta = 0;
      }
      d.volTotalMl += Math.max(0, delta);
    }

    var m = {
      t: lectura.t || Date.now(),
      pesoG: lectura.pesoG,
      volMl: volMl,
      volTotalMl: viejo ? volTotalViejo : d.volTotalMl,
      tempC: lectura.tempC,
      rgb: lectura.rgb === undefined ? [240, 224, 90] : lectura.rgb,   // null = sin sensor de color
      bat: lectura.bat === undefined ? d.bat : lectura.bat,
      rssi: lectura.rssi === undefined ? d.rssi : lectura.rssi,
      origen: lectura.origen || 'enlace'
    };
    if (lectura.horaAprox) m.horaAprox = true;

    d.muestras.push(m);
    // Las muestras del búfer pueden llegar desordenadas: se reordena por tiempo.
    if (prev && m.t < prev.t) d.muestras.sort(function (a, b) { return a.t - b.t; });

    d.ultimoDato = Math.max(d.ultimoDato || 0, m.t);
    d.ultimoContacto = Date.now();   // reloj de pared: mide el silencio del enlace
    d.reloj = Math.max(d.reloj || 0, m.t);
    if (viejo) { podar(d); return m; }   // historial: no cambia el estado actual
    d.bat = m.bat; d.rssi = m.rssi;
    if (lectura.fuente !== undefined) d.fuente = lectura.fuente;
    if (lectura.origen === 'enlace' || lectura.origen === 'buffer') {
      if (lectura.sinBateria !== undefined) d.sinBateria = !!lectura.sinBateria;
      // Lo que informa el propio equipo (diuresis, alarmas y fallas del firmware)
      if (lectura.equipo) d.equipo = lectura.equipo;
    }
    if (d.estado !== 'en-linea' && lectura.origen !== 'buffer') d.estado = 'en-linea';

    podar(d);
    return m;
  }

  function podar(d) {
    var limite = (d.reloj || Date.now()) - E.medicion.horasHistorial * 3600000;
    var i = 0;
    while (i < d.muestras.length && d.muestras[i].t < limite) i++;
    if (i > 0) d.muestras = d.muestras.slice(i);
  }

  function camaId(d) { var c = camaDeDispositivo(d.id); return c ? c.id : null; }

  /* ============================ Eventos ============================= */

  function registrarEvento(camaId, tipo, texto, dispId, operador) {
    var ev = { id: U.id('ev'), t: Date.now(), camaId: camaId, tipo: tipo, texto: texto, operador: operador || null };
    E.eventos.push(ev);
    if (E.eventos.length > 400) E.eventos = E.eventos.slice(-300);
    if (dispId && E.dispositivos[dispId]) {
      E.dispositivos[dispId].eventos.push(ev);
      if (E.dispositivos[dispId].eventos.length > 200) {
        E.dispositivos[dispId].eventos = E.dispositivos[dispId].eventos.slice(-120);
      }
    }
    if (typeof Nube !== 'undefined' && Nube.activo()) Nube.agregarEvento(ev);
    return ev;
  }

  /* ==================== Fusión de cambios remotos ==================== */
  /* Llamado desde Nube cuando otra computadora modifica pacientes, camas
     o agrega un evento. Nunca toca muestras/dispositivos en vivo: eso
     sigue siendo local a cada navegador. */

  function aplicarPacienteRemoto(p) {
    if (aliasPaciente[p.id]) return;          // copia ya unificada
    E.pacientes[p.id] = p;
    deduplicarPacientes();
  }

  function aplicarCamaRemota(data) {
    var cama = buscarCama(data.id);
    if (!cama) {
      if (E.camas.length >= CFG.maxCamas) return;   // la sala ya está completa
      cama = { id: data.id, etiqueta: data.etiqueta || data.id, pacienteId: null, dispositivoId: null };
      E.camas.push(cama);
    }
    if (data.etiqueta) cama.etiqueta = data.etiqueta;
    cama.pacienteId = idPaciente(data.pacienteId) || null;
    cama.dispositivoId = data.dispositivoId || null;
    cama.serieInventario = data.serieInventario || null;
    // Si en otra computadora se asignó un paciente nuevo a este equipo,
    // acá también se arranca de cero.
    if (cama.dispositivoId && E.dispositivos[cama.dispositivoId]) {
      historialParaPaciente(E.dispositivos[cama.dispositivoId], cama.pacienteId, cama.id, null);
    }
  }

  /* Las camas de la sala son las de la base compartida: todas las
     computadoras tienen que ver las mismas. Las camas que solo existen en
     este navegador (por ejemplo, las de la sala de ejemplo) se sacan.
     Devuelve 'subir' si la base todavía no tiene camas: en ese caso las de
     este navegador pasan a ser las de la sala. */
  function sincronizarCamasConNube(mapa, desdeCache) {
    var ids = Object.keys(mapa || {});
    if (!ids.length) return desdeCache ? 'esperar' : 'subir';
    E.camas = E.camas.filter(function (c) { return !!mapa[c.id]; });
    ids.forEach(function (id) { aplicarCamaRemota(mapa[id]); });
    E.camas.sort(function (a, b) {
      return String(a.etiqueta).localeCompare(String(b.etiqueta), 'es', { numeric: true });
    });
    return 'ok';
  }

  function aplicarEventoRemoto(ev) {
    if (E.eventos.some(function (e) { return e.id === ev.id; })) return;
    E.eventos.push(ev);
    E.eventos.sort(function (a, b) { return a.t - b.t; });
    if (E.eventos.length > 400) E.eventos = E.eventos.slice(-300);
  }

  /* ====================== Cálculos sobre la serie ==================== */

  /* Horas de batería restante, estimadas por la tasa de descarga real de
     las últimas horas (no un supuesto fijo): compara la batería de ahora
     contra la de hace hasta 4 h. Sirve sobre todo cuando el equipo está
     incomunicado (no se sabe cuándo va a poder cargarse). Null si no hay
     suficiente historial o si la batería no está cayendo (recién cambiada,
     o el equipo está enchufado). */
  function horasBateriaRestante(d) {
    var ms = d.muestras;
    if (ms.length < 2) return null;
    var fin = ms[ms.length - 1];
    var ini = fin, ventanaMs = 4 * 3600000;
    for (var i = ms.length - 1; i >= 0; i--) {
      if (fin.t - ms[i].t > ventanaMs) break;
      ini = ms[i];
    }
    var horas = (fin.t - ini.t) / 3600000;
    if (horas <= 0) return null;
    var caida = ini.bat - fin.bat;
    if (caida <= 0) return null;
    return fin.bat / (caida / horas);
  }

  /* Volumen acumulado interpolado en un instante t. */
  function volumenEn(muestras, t) {
    if (!muestras.length) return null;
    if (t <= muestras[0].t) return muestras[0].volTotalMl;
    if (t >= muestras[muestras.length - 1].t) return muestras[muestras.length - 1].volTotalMl;
    var lo = 0, hi = muestras.length - 1, mid;
    while (hi - lo > 1) {
      mid = (lo + hi) >> 1;
      if (muestras[mid].t <= t) lo = mid; else hi = mid;
    }
    var a = muestras[lo], b = muestras[hi];
    var f = (t - a.t) / Math.max(1, b.t - a.t);
    return a.volTotalMl + (b.volTotalMl - a.volTotalMl) * f;
  }

  /* Tasa media de diuresis en los últimos `minutos`, en mL/h.
     Devuelve null si no hay ventana suficiente para que el número signifique algo. */
  function tasaMlH(d, minutos) {
    var ms = d.muestras;
    if (ms.length < 2) return null;
    var fin = ms[ms.length - 1].t;
    var c = cobertura(ms, fin - minutos * 60000, fin);
    // Solo cuenta el tiempo con datos: las horas en que el equipo estuvo
    // apagado o sin enlace no se toman como "0 mL".
    if (c.horas * 60 < E.medicion.ventanaMinimaMin) return null;
    return c.ml / c.horas;
  }

  /* Huecos: si entre dos muestras pasaron más de HUECO_MAX_MS, no se sabe
     qué pasó en el medio (equipo apagado, sin enlace) y ese tramo queda
     "sin datos": no se interpola volumen ni se cuenta como tiempo medido. */
  var HUECO_MAX_MS = 5 * 60000;

  /* Volumen producido y horas con datos dentro de [t0, t1]. */
  function cobertura(ms, t0, t1) {
    var ml = 0, horasCub = 0;
    for (var i = 1; i < ms.length; i++) {
      var a = ms[i - 1], b = ms[i];
      if (b.t <= t0) continue;
      if (a.t >= t1) break;
      var dt = b.t - a.t;
      if (dt <= 0 || dt > HUECO_MAX_MS) continue;
      var x0 = Math.max(a.t, t0), x1 = Math.min(b.t, t1);
      if (x1 <= x0) continue;
      var f = (x1 - x0) / dt;
      ml += Math.max(0, b.volTotalMl - a.volTotalMl) * f;
      horasCub += (x1 - x0) / 3600000;
    }
    return { ml: ml, horas: horasCub };
  }

  /* Serie de diuresis por hora de reloj (para el gráfico de barras). */
  /* Siempre devuelve exactamente `horas` casilleros (uno por hora), aunque
     el dispositivo no tenga tanto historial: las horas sin datos quedan
     marcadas con sinDatos:true en vez de omitirse, para que el rango
     elegido (6/12/24 h) ocupe siempre el ancho completo del gráfico. */
  function bucketsHorarios(d, horas) {
    var ms = d.muestras;
    var hayDatos = ms.length >= 2;
    var fin = hayDatos ? ms[ms.length - 1].t : (d.reloj || Date.now());
    var finHora = Math.ceil(fin / 3600000) * 3600000;
    var out = [];
    for (var h = horas - 1; h >= 0; h--) {
      var t1 = finHora - h * 3600000;
      var t0 = t1 - 3600000;
      var bucket = { t0: t0, t1: t1, ml: null, mlH: null, parcial: false, sinDatos: true };
      if (hayDatos && t1 >= ms[0].t) {
        // Solo el tiempo con datos (los huecos sin enlace no cuentan como 0 mL)
        var cub = cobertura(ms, t0, t1);
        var fraccion = cub.horas;
        if (fraccion > 0.08) {                        // hora demasiado incompleta: se descarta igual
          bucket.ml = cub.ml;
          bucket.mlH = cub.ml / fraccion;             // normalizado a hora completa
          bucket.parcial = fraccion < 0.95;
          bucket.sinDatos = false;
        }
      }
      out.push(bucket);
    }
    return out;
  }

  /* Horas consecutivas (contando desde ahora hacia atrás) por debajo de un umbral. */
  function horasBajoUmbral(buckets, pesoKg, umbralMlKgH) {
    var n = 0;
    for (var i = buckets.length - 1; i >= 0; i--) {
      if (buckets[i].parcial && i === buckets.length - 1) continue;   // la hora en curso no cuenta
      if (buckets[i].sinDatos) break;   // un hueco sin datos corta la racha: no se puede afirmar que siguió igual
      if (buckets[i].mlH / pesoKg < umbralMlKgH) n++; else break;
    }
    return n;
  }

  /* Tiempo sin flujo apreciable (posible sonda acodada u obstruida). */
  function minutosSinFlujo(d) {
    var ms = d.muestras;
    if (ms.length < 2) return 0;
    var fin = ms[ms.length - 1];
    for (var i = ms.length - 2; i >= 0; i--) {
      // Un hueco sin datos corta la cuenta: no se sabe si hubo flujo
      if (ms[i + 1].t - ms[i].t > HUECO_MAX_MS) return (fin.t - ms[i + 1].t) / 60000;
      if (fin.volTotalMl - ms[i].volTotalMl > 1.5) {
        return (fin.t - ms[i + 1].t) / 60000;
      }
    }
    return (fin.t - ms[0].t) / 60000;
  }

  /* ========================= Métricas de cama ======================== */

  function metricas(cama) {
    var d = cama.dispositivoId ? E.dispositivos[cama.dispositivoId] : null;
    var p = cama.pacienteId ? E.pacientes[cama.pacienteId] : null;
    if (!d) return { vacio: true, paciente: p, dispositivo: null };

    var ms = d.muestras;
    var ultima = ms.length ? ms[ms.length - 1] : null;
    var ahora = d.reloj || Date.now();
    var pesoKg = p ? p.pesoKg : null;
    // Equipo real: se muestra lo que mide el ESP32 (total y temperatura habilitada)
    var eqReal = d.tipo === 'real' && d.equipo ? d.equipo : null;
    var tempDeshab = !!(eqReal && eqReal.tempHab === false);

    var mlH1 = tasaMlH(d, E.medicion.ventanaDiuresisMin);
    var mlHInst = tasaMlH(d, E.medicion.ventanaInstantMin);
    var mlH6 = tasaMlH(d, 360);
    var mlH24 = tasaMlH(d, 1440);
    var buckets = bucketsHorarios(d, 24);

    var m = {
      vacio: false,
      cama: cama,
      paciente: p,
      dispositivo: d,
      ultima: ultima,
      ahora: ahora,
      sinSenalSeg: d.ultimoContacto ? (Date.now() - d.ultimoContacto) / 1000 : Infinity,

      volBolsaMl: ultima ? ultima.volMl : null,
      volTotalMl: (eqReal && eqReal.total !== null && eqReal.total !== undefined) ? eqReal.total : d.volTotalMl,
      llenado: ultima ? U.clamp(ultima.volMl / E.medicion.capacidadBolsaML, 0, 1) : 0,

      mlH: mlH1, mlHInst: mlHInst, mlH6: mlH6, mlH24: mlH24,
      mlKgH: (mlH1 !== null && pesoKg) ? mlH1 / pesoKg : null,
      mlKgH6: (mlH6 !== null && pesoKg) ? mlH6 / pesoKg : null,
      mlKgH24: (mlH24 !== null && pesoKg) ? mlH24 / pesoKg : null,
      umbralMlH: pesoKg ? CFG.umbrales.oliguria * pesoKg : null,
      umbralPoliuriaMlH: pesoKg ? CFG.umbrales.poliuria * pesoKg : null,

      buckets: buckets,
      tempC: (ultima && !tempDeshab) ? ultima.tempC : null,
      tempDeshab: tempDeshab,
      tempMax6h: null,
      color: (ultima && ultima.rgb) ? U.clasificarColor(ultima.rgb) : null,
      bat: d.bat, rssi: d.rssi,
      sinBateria: !!d.sinBateria,
      equipo: d.equipo || null,
      minSinFlujo: minutosSinFlujo(d),
      horasOliguria: (pesoKg && buckets.length) ? horasBajoUmbral(buckets, pesoKg, CFG.umbrales.oliguria) : 0,
      horasOliguriaGrave: (pesoKg && buckets.length) ? horasBajoUmbral(buckets, pesoKg, CFG.umbrales.oliguriaGrave) : 0,
      horasAnuria: (pesoKg && buckets.length) ? horasBajoUmbral(buckets, pesoKg, CFG.umbrales.anuria) : 0,
      muestrasBuffer: 0
    };

    // Temperatura máxima y muestras reconstruidas en las últimas 6 h
    var t6 = ahora - 6 * 3600000, i;
    for (i = ms.length - 1; i >= 0 && ms[i].t >= t6; i--) {
      if (!tempDeshab && ms[i].tempC !== null && ms[i].tempC !== undefined &&
          (m.tempMax6h === null || ms[i].tempC > m.tempMax6h)) m.tempMax6h = ms[i].tempC;
      if (ms[i].origen === 'buffer') m.muestrasBuffer++;
    }

    m.kdigo = estadioKdigo(m);
    return m;
  }

  /* Estadio KDIGO de lesión renal aguda según el criterio de diuresis. */
  function estadioKdigo(m) {
    if (!m.paciente || !m.buckets.length) return 0;
    if (m.horasAnuria >= CFG.umbrales.horasAnuria) return 3;
    if (m.horasOliguriaGrave >= CFG.umbrales.horasKdigo3) return 3;
    if (m.horasOliguria >= CFG.umbrales.horasKdigo2) return 2;
    if (m.horasOliguria >= CFG.umbrales.horasKdigo1) return 1;
    return 0;
  }

  /* Camas visibles según el modo de operación. */
  function camasVisibles() {
    return E.camas.filter(function (c) {
      if (!c.dispositivoId) return true;
      var d = E.dispositivos[c.dispositivoId];
      if (!d) return true;
      if (E.modo === 'piloto') return true;
      return d.tipo === 'real' || E.mostrarPilotoEnReal;
    });
  }

  return {
    estado: E,
    inicializar: inicializar,
    crearDispositivo: crearDispositivo,
    buscarPorSerie: buscarPorSerie,
    buscarCama: buscarCama,
    camaDeDispositivo: camaDeDispositivo,
    dispositivosLibres: dispositivosLibres,
    camasLibres: camasLibres,
    eliminarCama: eliminarCama,
    asignar: asignar,
    trasladarPaciente: trasladarPaciente,
    altaPaciente: altaPaciente,
    pacientePorHc: pacientePorHc,
    deduplicarPacientes: deduplicarPacientes,
    reiniciarDispositivo: reiniciarDispositivo,
    reiniciarHistorial: reiniciarHistorial,
    ingresarMuestra: ingresarMuestra,
    registrarEvento: registrarEvento,
    metricas: metricas,
    bucketsHorarios: bucketsHorarios,
    volumenEn: volumenEn,
    tasaMlH: tasaMlH,
    horasBateriaRestante: horasBateriaRestante,
    camasVisibles: camasVisibles,
    aplicarPacienteRemoto: aplicarPacienteRemoto,
    aplicarCamaRemota: aplicarCamaRemota,
    sincronizarCamasConNube: sincronizarCamasConNube,
    aplicarEventoRemoto: aplicarEventoRemoto
  };
})();
