/* =====================================================================
   alertas.js · Motor de alarmas clínicas y técnicas.

   Cada regla devuelve una alerta con un código estable (cama + tipo) para
   que la misma condición no vuelva a sonar en cada refresco: se "engancha"
   mientras dura, se puede reconocer (silenciar) y se apaga sola cuando la
   condición desaparece.

   Niveles:  critica > alta > media > tecnica
   Equivalencia con el firmware (IEC 60601-1-8): MEDIA -> 'media',
   BAJA -> 'tecnica'. El firmware no usa ALTA, asi que las camas no la usan.
   ===================================================================== */

var Alertas = (function () {

  var activas = {};          // codigo -> alerta ya confirmada (se ve en pantalla)
  var pendientes = {};       // codigo -> { alerta, desde } candidata, todavía sin confirmar
  var porResolver = {};      // codigo -> { desde } activa pero la condición ya no se cumple
  var ORDEN = { critica: 0, alta: 1, media: 2, tecnica: 3 };
  var oyentes = [];
  var sonido = { nivel: null, t: 0 };
  var REPITE_MS = { critica: 6000, alta: 6000, media: 7000, tecnica: 20000 };

  /* Una lectura ruidosa aislada (temperatura, color) puede cruzar un umbral
     por un instante y volver enseguida. Para no abrir y cerrar la misma
     alerta —y hacer sonar la alarma— en cada muestra, una condición tiene
     que sostenerse este tiempo antes de confirmarse o de darse por resuelta. */
  var DEBOUNCE_MS = 6000;

  /* Diuresis baja en mL/h, igual que el firmware (UMBRAL_DH_MLH):
     ultima hora < 30 mL/h y promedio de 6 h < 30 mL/h. Sin peso. */
  var DH_UMBRAL_MLH = 30;

  /* Nombres que manda el firmware -> [prioridad, título, detalle].
     Prioridades iguales a PRIO_AL / PRIO_FA del firmware. */
  var ALARMAS_EQUIPO = {
    BOLSA_LLENA: ['media', 'Bolsa llena', 'el equipo informa la bolsa llena. Vaciarla y apretar TARE.'],
    OLIGURIA:    ['media', 'Diuresis baja (1 h)', 'diuresis de la última hora por debajo del umbral del equipo'],
    OLIGURIA_6H: ['media', 'Diuresis baja (promedio 6 h)', 'promedio de las últimas 6 h por debajo del umbral del equipo'],
    COLOR:       ['media', 'Color anómalo (rojizo)', 'el equipo detectó orina rojiza. Se reconoce con ALARMA en el equipo.'],
    FIEBRE:      ['media', 'Fiebre', 'temperatura vesical por encima de 38 °C'],
    BATERIA:     ['tecnica', 'Batería baja', 'el equipo informa batería baja. Conectar a la red.']
  };
  var FALLAS_EQUIPO = {
    BALANZA:       ['media', 'Falla de la balanza', 'la celda de carga no responde. El volumen puede no estar actualizado.'],
    BOLSA_VACIADA: ['tecnica', 'Bolsa vaciada sin tara', 'el peso bajó mucho. Si se vació o cambió la bolsa, apretar TARE.'],
    COLOR:         ['tecnica', 'Falla del sensor de color', 'el sensor de color no responde.'],
    TEMP:          ['tecnica', 'Falla del sensor de temperatura', 'termistor en corto, desconectado o fuera de rango.'],
    MEMORIA:       ['tecnica', 'Falla de la memoria del equipo', 'no se puede guardar el búfer en la flash.'],
    CONFIG_TEMP:   ['media', 'Falta configurar la temperatura', 'responder en el equipo si se mide la temperatura vesical (TARE = sí, ALARMA = no).']
  };
  function detalleEquipo(nom, m, txt) {
    var e = m.equipo || {};
    if (nom === 'OLIGURIA' && e.dh !== null && e.dh !== undefined) return txt + ' (' + U.num(e.dh, 0) + ' mL/h).';
    if (nom === 'FIEBRE' && m.tempC !== null && m.tempC !== undefined) return txt + ' (' + U.num(m.tempC, 1) + ' °C).';
    return txt + (/[.)]$/.test(txt) ? '' : '.');
  }

  /* ------------------------- Reglas por cama ------------------------- */
  function reglas(m) {
    var out = [];
    var U_ = CFG.umbrales;
    var cama = m.cama, p = m.paciente, d = m.dispositivo;
    var ref = cama.etiqueta;

    function a(tipo, nivel, titulo, detalle, mudo) {
      out.push({
        codigo: cama.id + ':' + tipo, camaId: cama.id, ref: ref, tipo: tipo,
        nivel: nivel, titulo: titulo, detalle: detalle, mudo: !!mudo
      });
    }

    /* ---- Técnicas: primero, porque condicionan la lectura de las demás ---- */
    if (m.sinSenalSeg > U_.segundosSinDatos) {
      a('enlace', 'tecnica', 'Sin señal del dispositivo',
        (isFinite(m.sinSenalSeg)
          ? d.serie + ' no transmite hace ' + U.duracion(m.sinSenalSeg * 1000)
          : d.serie + ' todavía no transmitió desde que se abrió la página') +
        '. Los datos mostrados son los últimos recibidos.');
    }
    if (!p) {
      a('sinpaciente', 'tecnica', 'Dispositivo sin paciente',
        d.serie + ' está midiendo pero no tiene paciente vinculado.');
    }
    /* ---- Equipo real: la central muestra EXACTAMENTE lo que manda el ESP32 ----
       Cada nombre de "alarmas" y "fallas" del firmware se muestra con la misma
       prioridad que tiene en el equipo (IEC 60601-1-8): MEDIA -> 'media',
       BAJA -> 'tecnica'. La central no calcula alarmas propias para el equipo
       real; solo agrega "Sin señal" (si se corta el enlace el ESP32 no puede
       avisar) y "Dispositivo sin paciente". */
    var eq = m.equipo || { alarmas: [], fallas: [] };
    if (d.tipo === 'real') {
      // Lo que se reconoció o pausó con ALARMA en el equipo tampoco suena acá
      var enPausa = (eq.pausa || 0) > 0;
      (eq.alarmas || []).forEach(function (nom) {
        var def = ALARMAS_EQUIPO[nom] || ['media', 'Alarma del equipo: ' + nom, ''];
        var rec = (eq.rec || []).indexOf(nom) >= 0;
        a('eq-al-' + nom, def[0], def[1],
          d.serie + ': ' + detalleEquipo(nom, m, def[2]) +
          (rec ? ' Reconocida en el equipo (recordatorio cada 15 min).' : enPausa ? ' Audio en pausa en el equipo.' : ''),
          rec || enPausa);
      });
      (eq.fallas || []).forEach(function (nom) {
        if (nom === 'SIN_CENTRAL') return;     // si llega el dato, la central está conectada
        var def = FALLAS_EQUIPO[nom] || ['tecnica', 'Falla del equipo: ' + nom, ''];
        a('eq-fa-' + nom, def[0], def[1], d.serie + ': ' + def[2], enPausa);
      });
      return out;
    }

    if (m.sinBateria) {
      /* sin batería conectada: el equipo funciona enchufado, no hay alerta */
    } else if (d.tipo === 'real') {
      /* igual que el firmware: solo avisa cuando manda la alarma BATERIA */
      if (eq.alarmas && eq.alarmas.indexOf('BATERIA') >= 0)
        a('bateria', 'tecnica', 'Batería baja', d.serie + ': el equipo informa batería baja. Conectar a la red.');
    } else if (m.bat <= U_.bateriaBaja) {
      // Piloto: igual que el equipo, sin porcentaje
      a('bateria', 'tecnica', 'Batería baja', d.serie + ': batería baja. Conectar a la red.');
    }

    /* ---- Bolsa colectora ---- */
    var llenaEquipo = eq.alarmas && eq.alarmas.indexOf('BOLSA_LLENA') >= 0;
    // Equipo real: solo la alarma que manda el ESP32 (BOLSA_LLENA)
    var llenaWeb = d.tipo !== 'real' && m.llenado >= U_.bolsaCritica;
    if (llenaWeb || llenaEquipo) {
      a('bolsa', 'media', 'Bolsa llena',
        'Colector al ' + Math.round(m.llenado * 100) + ' % (' + U.num(m.volBolsaMl, 0) + ' mL). Vaciar ahora: la medición se pierde si rebalsa.');
    } else if (d.tipo !== 'real' && m.llenado >= U_.bolsaAviso) {
      a('bolsa', 'media', 'Bolsa próxima al límite',
        'Colector al ' + Math.round(m.llenado * 100) + ' %. Programar el vaciado.');
    }

    /* ---- Temperatura ----
       Igual que el firmware: solo hay alarma de FIEBRE (no de hipotermia).
       Con el equipo real se usa la alarma que manda el ESP32 ("FIEBRE":
       > 38 °C en 5 lecturas seguidas), así la central y la luz roja del
       equipo coinciden. En las camas piloto se usa el umbral de config. */
    if (d.tipo === 'real') {
      if (eq.alarmas && eq.alarmas.indexOf('FIEBRE') >= 0) {
        a('temp', 'media', 'Fiebre',
          (m.tempC !== null ? U.num(m.tempC, 1) + ' °C medidos en la vejiga. ' : '') + 'Alarma informada por el equipo.');
      }
    } else if (m.tempC !== null && m.tempC > U_.tempFebril) {
      // Piloto: misma regla que el firmware (FIEBRE por encima de 38 °C)
      a('temp', 'media', 'Fiebre', U.num(m.tempC, 1) + ' °C medidos en la vejiga.');
    }

    /* ---- Color (clasificación del equipo: Normal / Anómalo) ---- */
    if (m.color && m.color.clave === 'anomalo') {
      a('color', 'media', 'Color anómalo (rojizo)', m.color.detalle);
    }

    /* ---- Diuresis del equipo real ----
       Igual que el firmware: la central no calcula oliguria por su cuenta;
       solo avisa cuando el ESP32 manda "OLIGURIA" (ultima hora < 30 mL/h)
       u "OLIGURIA_6H" (promedio de las ultimas 6 h < 30 mL/h). */
    if (d.tipo === 'real') {
      if (eq.alarmas && eq.alarmas.indexOf('OLIGURIA') >= 0) {
        a('oliguria', 'media', 'Diuresis baja (1 h)',
          'El equipo informa diuresis de la última hora por debajo de ' + DH_UMBRAL_MLH + ' mL/h' +
          (m.equipo && m.equipo.dh !== null && m.equipo.dh !== undefined ? ' (' + U.num(m.equipo.dh, 0) + ' mL/h)' : '') + '.');
      }
      if (eq.alarmas && eq.alarmas.indexOf('OLIGURIA_6H') >= 0) {
        a('oliguria6h', 'media', 'Diuresis baja (promedio 6 h)',
          'El equipo informa un promedio de las últimas 6 h por debajo de ' + DH_UMBRAL_MLH + ' mL/h' +
          (m.mlH6 !== null && m.mlH6 !== undefined ? ' (' + U.num(m.mlH6, 0) + ' mL/h)' : '') + '.');
      }
      return out;
    }

    /* ---- Diuresis de las camas piloto: mismos umbrales que el firmware ---- */
    if (m.mlH !== null && m.mlH !== undefined && m.mlH < DH_UMBRAL_MLH) {
      a('oliguria', 'media', 'Diuresis baja (1 h)',
        U.num(m.mlH, 0) + ' mL/h en la última hora (umbral ' + DH_UMBRAL_MLH + ' mL/h).');
    }
    if (m.mlH6 !== null && m.mlH6 !== undefined && m.mlH6 < DH_UMBRAL_MLH) {
      a('oliguria6h', 'media', 'Diuresis baja (promedio 6 h)',
        U.num(m.mlH6, 0) + ' mL/h promedio en las últimas 6 h (umbral ' + DH_UMBRAL_MLH + ' mL/h).');
    }

    /* ---- Diuresis de las camas piloto ----
       Misma lógica que el equipo real: no se generan alarmas por KDIGO ni
       por mL/kg/h (el firmware tiene USAR_KDIGO apagado). Para volver a
       activarlas, poner DIURESIS_KDIGO_PILOTO = true. */
    var DIURESIS_KDIGO_PILOTO = false;
    if (DIURESIS_KDIGO_PILOTO && p && m.mlKgH !== null) {
    if (m.kdigo === 3) {
      a('kdigo', 'critica', 'LRA KDIGO estadio 3',
        'Diuresis < 0,3 mL/kg/h durante ' + m.horasOliguriaGrave + ' h' +
        (m.horasAnuria >= U_.horasAnuria ? ' · anuria ' + m.horasAnuria + ' h' : '') +
        '. Avisar al médico de guardia.');
    } else if (m.kdigo === 2) {
      a('kdigo', 'critica', 'LRA KDIGO estadio 2',
        'Oliguria sostenida hace ' + m.horasOliguria + ' h (' + U.num(m.mlKgH, 2) + ' mL/kg/h).');
    } else if (m.kdigo === 1) {
      a('kdigo', 'alta', 'LRA KDIGO estadio 1',
        'Oliguria hace ' + m.horasOliguria + ' h. Revisar balance y perfusión.');
    } else if (m.mlKgH < U_.anuria) {
      a('anuria', 'critica', 'Anuria',
        'Prácticamente sin diuresis en la última hora (' + U.num(m.mlH, 0) + ' mL/h).');
    } else if (m.mlKgH < U_.oliguria) {
      a('oliguria', 'media', 'Diuresis por debajo del objetivo',
        U.num(m.mlKgH, 2) + ' mL/kg/h · objetivo ≥ ' + U.num(p.objetivoMlKgH, 1) +
        '. Lleva ' + (m.horasOliguria || '<1') + ' h.');
    } else if (m.mlKgH > U_.poliuria) {
      a('poliuria', 'alta', 'Poliuria',
        U.num(m.mlKgH, 1) + ' mL/kg/h (' + U.num(m.mlH, 0) + ' mL/h). Riesgo de hipovolemia y trastorno electrolítico.');
    }
    }

    /* ---- Sonda / flujo ---- */
    if (m.minSinFlujo >= U_.minutosSinFlujo && m.llenado < U_.bolsaAviso) {
      a('obstruccion', 'alta', 'Posible obstrucción de sonda',
        'Sin incremento de volumen hace ' + U.duracion(m.minSinFlujo * 60000) +
        ' con peso estable. Verificar acodamiento o coágulos.');
    }

    return out;
  }

  /* --------------------- Ciclo de vida de la alerta ------------------ */
  function actualizar() {
    var vistas = {}, nuevas = [];
    var ahora = Date.now();
    var camas = Modelo.camasVisibles();

    camas.forEach(function (c) {
      var m = Modelo.metricas(c);
      if (m.vacio) return;
      reglas(m).forEach(function (al) {
        vistas[al.codigo] = true;
        delete porResolver[al.codigo];   // sigue cumpliéndose: se cancela cualquier resolución pendiente

        var prev = activas[al.codigo];
        if (prev) {
          prev.titulo = al.titulo; prev.detalle = al.detalle; prev.mudo = al.mudo;
          if (ORDEN[al.nivel] < ORDEN[prev.nivel]) {
            // Un empeoramiento reabre la alerta aunque estuviera reconocida.
            prev.nivel = al.nivel; prev.reconocida = false;
            delete Modelo.estado.reconocidas[al.codigo];
            nuevas.push(prev);
          } else if (prev.reconocida) {
            // Sigue igual de mal: si ya pasó el tiempo de gracia elegido al
            // silenciarla sin que nadie la haya resuelto, vuelve a sonar sola.
            var silencio = Modelo.estado.reconocidas[al.codigo];
            var ventanas = CFG.umbrales.reAlertaMin[prev.nivel] || {};
            var motivo = (silencio && silencio.motivo) || 'espera';
            var ventanaMs = (ventanas[motivo] || 60) * 60000;
            if (silencio && (ahora - silencio.en) >= ventanaMs) {
              prev.reconocida = false;
              delete Modelo.estado.reconocidas[al.codigo];
              nuevas.push(prev);
              Modelo.registrarEvento(prev.camaId, 'alerta',
                'Persiste: ' + prev.titulo + ' (silenciada como "' +
                (motivo === 'atendido' ? 'paciente atendido' : 'paciente en espera') +
                '" hace ' + U.duracion(ahora - silencio.en) + ', sigue sin resolverse)');
            }
          }
          return;
        }

        var cand = pendientes[al.codigo];
        if (!cand) { pendientes[al.codigo] = { alerta: al, desde: ahora }; return; }
        cand.alerta = al;   // se sostiene: se refresca el detalle por si tarda en confirmarse
        if (ahora - cand.desde < DEBOUNCE_MS) return;   // todavía no se sostuvo lo suficiente

        al.desde = ahora;
        al.reconocida = !!Modelo.estado.reconocidas[al.codigo];
        activas[al.codigo] = al;
        nuevas.push(al);
        delete pendientes[al.codigo];
        Modelo.registrarEvento(al.camaId, 'alerta', '[' + al.nivel.toUpperCase() + '] ' + al.titulo);
      });
    });

    // Una candidata que dejó de verse este ciclo no llegó a sostenerse: se descarta.
    Object.keys(pendientes).forEach(function (cod) { if (!vistas[cod]) delete pendientes[cod]; });

    // Se apagan (tras el tiempo de confirmación) las que ya no se cumplen.
    Object.keys(activas).forEach(function (cod) {
      if (vistas[cod]) return;
      var res = porResolver[cod];
      if (!res) { porResolver[cod] = { desde: ahora }; return; }
      if (ahora - res.desde < DEBOUNCE_MS) return;
      var al = activas[cod];
      Modelo.registrarEvento(al.camaId, 'alerta', 'Resuelta: ' + al.titulo);
      delete activas[cod];
      delete Modelo.estado.reconocidas[cod];
      delete porResolver[cod];
    });

    // Sonido: sólo la más grave de las nuevas, y sólo si no está reconocida.
    var sonar = null;
    nuevas.forEach(function (al) {
      if (al.reconocida || al.mudo) return;
      if (!sonar || ORDEN[al.nivel] < ORDEN[sonar.nivel]) sonar = al;
    });
    // Sonido como el equipo: suena la prioridad más alta sin silenciar y se
    // repite (MEDIA cada 7 s, BAJA/técnica cada 20 s) mientras siga activa.
    var peor = null;
    Object.keys(activas).forEach(function (cod) {
      var al = activas[cod];
      if (al.reconocida || al.mudo || al.tipo === 'sinpaciente') return;
      if (!peor || ORDEN[al.nivel] < ORDEN[peor.nivel]) peor = al;
    });
    if (!peor) { sonido.nivel = null; }
    else {
      var periodo = REPITE_MS[peor.nivel] || 20000;
      if (sonido.nivel !== peor.nivel || (sonar && !sonar.reconocida) || ahora - sonido.t >= periodo) {
        U.alarma(peor.nivel);
        sonido.nivel = peor.nivel; sonido.t = ahora;
      }
    }

    if (nuevas.length) oyentes.forEach(function (f) { f(nuevas); });
    return nuevas;
  }

  function lista() {
    return Object.keys(activas).map(function (k) { return activas[k]; })
      .sort(function (a, b) {
        if (a.reconocida !== b.reconocida) return a.reconocida ? 1 : -1;
        if (ORDEN[a.nivel] !== ORDEN[b.nivel]) return ORDEN[a.nivel] - ORDEN[b.nivel];
        return b.desde - a.desde;
      });
  }

  function porCama(camaId) {
    return lista().filter(function (a) { return a.camaId === camaId; });
  }

  /* Silencia una alerta activa por un tiempo acorde al motivo elegido
     (ver CFG.umbrales.reAlertaMin). No registra el evento: eso queda a
     cargo de quien llama, que conoce el nombre del operador. */
  function silenciar(codigo, motivo) {
    var al = activas[codigo];
    if (!al) return null;
    al.reconocida = true;
    Modelo.estado.reconocidas[codigo] = { en: Date.now(), motivo: motivo === 'atendido' ? 'atendido' : 'espera' };
    return al;
  }

  /* Nivel más grave de una cama; alimenta el color del borde de la tarjeta. */
  function nivelCama(camaId) {
    var as = porCama(camaId);
    if (!as.length) return 'ok';
    var peor = as.reduce(function (p, a) { return ORDEN[a.nivel] < ORDEN[p.nivel] ? a : p; });
    return { critica: 'critico', alta: 'grave', media: 'aviso', tecnica: 'sinsenal' }[peor.nivel];
  }

  function contarPorNivel() {
    var c = { critica: 0, alta: 0, media: 0, tecnica: 0 };
    lista().forEach(function (a) { c[a.nivel]++; });
    return c;
  }

  function alCambiar(f) { oyentes.push(f); }

  return {
    actualizar: actualizar, lista: lista, porCama: porCama,
    silenciar: silenciar,
    nivelCama: nivelCama, contarPorNivel: contarPorNivel, alCambiar: alCambiar
  };
})();
