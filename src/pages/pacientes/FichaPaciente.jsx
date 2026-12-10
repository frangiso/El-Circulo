import { useEffect, useState, useRef } from 'react'
import { doc, getDoc, setDoc, collection, query, where, getDocs, orderBy, updateDoc, writeBatch, deleteDoc, addDoc, arrayUnion, serverTimestamp } from 'firebase/firestore'
import { db } from '../../firebase'
import { useNavigate, useParams } from 'react-router-dom'
import { useCache } from '../../context/AppCache'
import { useAuth } from '../../context/AuthContext'
import { estadoPlan, diasHabilesRestantes, hoy, horaActual, mesActual, fmtMonto, esParticular as esPacienteParticular, requiereCopago as requiereCopagoFn, esPami as esPacientePami, escribirLog, necesitaToken } from '../../utils/helpers'

// ¿Le queda crédito de un pack de copagos prepago?
function tieneCreditoCopago(pac) {
  return !!pac?.copagoPlan && (pac.copagoPlan.sesionesUsadas || 0) < pac.copagoPlan.sesionesTotal
}

// Agrega un movimiento de entrada a la caja del mes actual (crea el doc si no existe)
async function agregarMovimientoCaja(mov) {
  const mesStr = mesActual()
  const cajaRef = doc(db, 'caja', 'caja_' + mesStr)
  const cajaSnap = await getDoc(cajaRef)
  if (cajaSnap.exists()) {
    await updateDoc(cajaRef, { movimientos: arrayUnion(mov) })
  } else {
    await setDoc(cajaRef, { mes: mesStr, saldoInicial: 0, movimientos: [mov], creadoEn: serverTimestamp() })
  }
}

// Busca y anula (no borra) el movimiento de caja generado por un turno puntual —
// para cuando se anula una sesión que ya había generado plata en Caja
async function anularMovimientoCajaDeTurno(turno, uid, nombre) {
  if (!turno.cajaMovMes) return
  try {
    const ref = doc(db, 'caja', 'caja_' + turno.cajaMovMes)
    const snap = await getDoc(ref)
    if (!snap.exists()) return
    const movs = snap.data().movimientos || []
    const idx = movs.findIndex(m => m.turnoId === turno.id && !m.anulado)
    if (idx === -1) return
    const nuevosMovs = [...movs]
    nuevosMovs[idx] = {
      ...nuevosMovs[idx],
      anulado: true,
      anuladoPor: uid,
      anuladoPorNombre: nombre,
      anuladoFecha: hoy(),
      anuladoHora: horaActual(),
      motivoAnulacion: 'Se anuló la sesión asociada'
    }
    await updateDoc(ref, { movimientos: nuevosMovs })
  } catch(err) { console.error('No se pudo anular el movimiento de caja de la sesión:', err) }
}

function fmtFecha(s) {
  if (!s) return '—'
  const [y,m,d] = s.split('-'); return `${d}/${m}/${y}`
}

// Modal recordatorio de token
function ModalToken({ obraSocial, onConfirmar, onCancelar }) {
  return (
    <div className="mo" onClick={e => { if (e.target === e.currentTarget) onCancelar() }}>
      <div className="mc">
        <div style={{ textAlign: 'center', marginBottom: 16 }}>
          <div style={{ fontSize: 36, marginBottom: 8 }}>🔑</div>
          <div className="mt" style={{ marginBottom: 6 }}>Recordatorio de token</div>
          <div style={{ fontSize: 13, color: '#666', lineHeight: 1.6 }}>
            Este paciente tiene <strong>{obraSocial}</strong>.<br />
            Antes de registrar la sesión, recordá pedirle el <strong>token de autorización</strong> al paciente.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, marginTop: 20 }}>
          <button className="btn bs" style={{ flex: 1 }} onClick={onCancelar}>Cancelar</button>
          <button className="btn bp" style={{ flex: 1 }} onClick={onConfirmar}>
            ✓ Token pedido, registrar sesión
          </button>
        </div>
      </div>
    </div>
  )
}

// Modal de pago — para registrar sesión particular (pagó / debe) o para saldar una deuda existente
function ModalPago({ soloPago, onConfirmar, onCancelar }) {
  const [pago, setPago] = useState('si')
  const [monto, setMonto] = useState('')
  const [medioPago, setMedioPago] = useState('efectivo')
  const [transferenciaA, setTransferenciaA] = useState('')

  function confirmar() {
    if (pago === 'si') {
      if (!monto || parseFloat(monto) <= 0) return alert('Ingresá el monto')
      if (medioPago === 'transferencia' && !transferenciaA.trim()) return alert('Ingresá a nombre de quién se transfirió')
      onConfirmar({ pagado: true, monto: parseFloat(monto), medioPago, transferenciaA: medioPago === 'transferencia' ? transferenciaA.trim() : null })
    } else {
      onConfirmar({ pagado: false })
    }
  }

  return (
    <div className="mo" onClick={e => { if (e.target === e.currentTarget) onCancelar() }}>
      <div className="mc">
        <div className="mt" style={{ marginBottom: 14 }}>{soloPago ? 'Registrar pago' : '¿Pagó la sesión?'}</div>
        {!soloPago && (
          <div className="row" style={{ gap: 10, marginBottom: 14 }}>
            <button type="button" className={'btn ' + (pago === 'si' ? 'bp' : 'bs')} style={{ flex: 1 }} onClick={() => setPago('si')}>Sí, pagó</button>
            <button type="button" className={'btn ' + (pago === 'no' ? 'bd' : 'bs')} style={{ flex: 1 }} onClick={() => setPago('no')}>No, queda debiendo</button>
          </div>
        )}
        {pago === 'si' && (
          <div className="fg" style={{ marginBottom: 14 }}>
            <div className="ff">
              <label>Monto *</label>
              <input type="number" min="0" step="0.01" value={monto} onChange={e => setMonto(e.target.value)} placeholder="Ej: 8500" autoFocus />
            </div>
            <div className="ff">
              <label>Medio de pago</label>
              <select value={medioPago} onChange={e => setMedioPago(e.target.value)}>
                <option value="efectivo">Efectivo</option>
                <option value="transferencia">Transferencia</option>
              </select>
            </div>
            {medioPago === 'transferencia' && (
              <div className="ff full">
                <label>¿A nombre de quién se transfirió? *</label>
                <input value={transferenciaA} onChange={e => setTransferenciaA(e.target.value)} placeholder="Ej: Franco Armand Pilon" />
              </div>
            )}
          </div>
        )}
        <div className="re">
          <button type="button" className="btn bs" onClick={onCancelar}>Cancelar</button>
          <button type="button" className="btn bp" onClick={confirmar}>Confirmar</button>
        </div>
      </div>
    </div>
  )
}

// Modal para cargar un pack de copagos prepago (ej: PAMI paga 5 o 10 sesiones juntas)
function ModalPack({ onConfirmar, onCancelar }) {
  const [sesiones, setSesiones] = useState('5')
  const [monto, setMonto] = useState('')
  const [medioPago, setMedioPago] = useState('efectivo')
  const [transferenciaA, setTransferenciaA] = useState('')
  const [saving, setSaving] = useState(false)
  const enviandoRef = useRef(false)

  async function confirmar() {
    if (!sesiones || parseInt(sesiones) <= 0) return alert('Ingresá la cantidad de sesiones')
    if (!monto || parseFloat(monto) <= 0) return alert('Ingresá el monto total')
    if (medioPago === 'transferencia' && !transferenciaA.trim()) return alert('Ingresá a nombre de quién se transfirió')
    // Guarda sincrónica contra doble click/doble tap (ver mismo patrón en NuevoPaciente):
    // "saving" recién se refleja en el próximo render, y antes de eso un segundo
    // tap todavía ve el botón habilitado — sin esto, un pack se puede cargar duplicado
    if (enviandoRef.current) return
    enviandoRef.current = true
    setSaving(true)
    await onConfirmar(parseInt(sesiones), parseFloat(monto), medioPago, medioPago === 'transferencia' ? transferenciaA.trim() : null)
    enviandoRef.current = false
    setSaving(false)
  }

  return (
    <div className="mo" onClick={e => { if (e.target === e.currentTarget) onCancelar() }}>
      <div className="mc">
        <div className="mt" style={{ marginBottom: 14 }}>Cargar pack de copagos</div>
        <div className="fg" style={{ marginBottom: 14 }}>
          <div className="ff">
            <label>Cantidad de sesiones *</label>
            <input type="number" min="1" value={sesiones} onChange={e => setSesiones(e.target.value)} autoFocus />
          </div>
          <div className="ff">
            <label>Monto total *</label>
            <input type="number" min="0" step="0.01" value={monto} onChange={e => setMonto(e.target.value)} placeholder="Ej: 25000" />
          </div>
          <div className="ff full">
            <label>Medio de pago</label>
            <select value={medioPago} onChange={e => setMedioPago(e.target.value)}>
              <option value="efectivo">Efectivo</option>
              <option value="transferencia">Transferencia</option>
            </select>
          </div>
          {medioPago === 'transferencia' && (
            <div className="ff full">
              <label>¿A nombre de quién se transfirió? *</label>
              <input value={transferenciaA} onChange={e => setTransferenciaA(e.target.value)} placeholder="Ej: Franco Armand Pilon" />
            </div>
          )}
        </div>
        <div style={{ fontSize: 12, color: '#888', marginBottom: 14 }}>
          Se carga como un solo movimiento en Caja. Si el paciente tiene sesiones sueltas marcadas "Debe", se saldan primero con este crédito (de más viejas a más nuevas) — el resto queda para las próximas sesiones, que se marcan pagadas automáticamente sin volver a preguntar.
        </div>
        <div className="re">
          <button type="button" className="btn bs" onClick={onCancelar} disabled={saving}>Cancelar</button>
          <button type="button" className="btn bp" onClick={confirmar} disabled={saving}>{saving ? 'Guardando...' : 'Guardar pack'}</button>
        </div>
      </div>
    </div>
  )
}

// Modal para corregir a mano el total/usadas de un pack ya cargado — por si quedó mal
// por un doble click al cargarlo, o por cualquier otro motivo. No genera movimiento en
// Caja (eso ya se cargó cuando se creó el pack): solo corrige los números.
function ModalEditarPack({ plan, onConfirmar, onCancelar }) {
  const [total, setTotal] = useState(String(plan.sesionesTotal ?? ''))
  const [usadas, setUsadas] = useState(String(plan.sesionesUsadas ?? 0))
  const [saving, setSaving] = useState(false)
  const enviandoRef = useRef(false)

  async function confirmar() {
    const t = parseInt(total), u = parseInt(usadas)
    if (isNaN(t) || t < 0) return alert('Ingresá el total de sesiones')
    if (isNaN(u) || u < 0) return alert('Ingresá las sesiones usadas')
    if (enviandoRef.current) return
    enviandoRef.current = true
    setSaving(true)
    await onConfirmar(t, u)
    enviandoRef.current = false
    setSaving(false)
  }

  return (
    <div className="mo" onClick={e => { if (e.target === e.currentTarget) onCancelar() }}>
      <div className="mc">
        <div className="mt" style={{ marginBottom: 6 }}>Corregir pack</div>
        <div style={{ fontSize: 12, color: '#888', marginBottom: 14 }}>
          Corrige directamente los números del pack (por ejemplo si quedó duplicado). No genera ni modifica ningún movimiento en Caja.
        </div>
        <div className="fg" style={{ marginBottom: 14 }}>
          <div className="ff">
            <label>Total de sesiones *</label>
            <input type="number" min="0" value={total} onChange={e => setTotal(e.target.value)} autoFocus />
          </div>
          <div className="ff">
            <label>Sesiones usadas *</label>
            <input type="number" min="0" value={usadas} onChange={e => setUsadas(e.target.value)} />
          </div>
        </div>
        <div className="re">
          <button type="button" className="btn bs" onClick={onCancelar} disabled={saving}>Cancelar</button>
          <button type="button" className="btn bp" onClick={confirmar} disabled={saving}>{saving ? 'Guardando...' : 'Guardar'}</button>
        </div>
      </div>
    </div>
  )
}

// Modal de motivo — para anular una sesión (queda registrada, no se borra)
function ModalMotivo({ titulo, resumen, onConfirmar, onCancelar }) {
  const [motivo, setMotivo] = useState('')
  const [saving, setSaving] = useState(false)

  async function confirmar() {
    if (!motivo.trim()) return alert('Escribí el motivo')
    setSaving(true)
    await onConfirmar(motivo.trim())
    setSaving(false)
  }

  return (
    <div className="mo" onClick={e => { if (e.target === e.currentTarget) onCancelar() }}>
      <div className="mc">
        <div className="mt" style={{ marginBottom: 6 }}>{titulo}</div>
        {resumen && <div style={{ fontSize: 13, color: '#666', marginBottom: 14 }}>{resumen}</div>}
        <div className="ff" style={{ marginBottom: 14 }}>
          <label>Motivo *</label>
          <textarea value={motivo} onChange={e => setMotivo(e.target.value)} placeholder="Ej: se cargó a un paciente equivocado" autoFocus />
        </div>
        <div className="re">
          <button type="button" className="btn bs" onClick={onCancelar} disabled={saving}>Cancelar</button>
          <button type="button" className="btn bd" onClick={confirmar} disabled={saving}>{saving ? 'Guardando...' : 'Confirmar anulación'}</button>
        </div>
      </div>
    </div>
  )
}

function FilaTurno({ turno, kines, onAnular, onCambiarKine, onCambiarHora, onMarcarPagada }) {
  const [editandoKine, setEditandoKine] = useState(false)
  const [loadingK, setLoadingK] = useState(false)
  const [editandoHora, setEditandoHora] = useState(false)
  const [horaInput, setHoraInput] = useState(turno.hora || '')
  const [loadingH, setLoadingH] = useState(false)
  const [anulando, setAnulando] = useState(false)
  const [modalAnular, setModalAnular] = useState(false)
  const [modalLiquidar, setModalLiquidar] = useState(false)
  const [liquidando, setLiquidando] = useState(false)

  async function liquidar(pagoInfo) {
    setModalLiquidar(false)
    setLiquidando(true)
    await onMarcarPagada(turno, pagoInfo)
    setLiquidando(false)
  }

  async function cambiarKine(kineId) {
    if (!kineId || kineId === turno.kinesiologoId) { setEditandoKine(false); return }
    setLoadingK(true)
    await onCambiarKine(turno, kineId)
    setEditandoKine(false)
    setLoadingK(false)
  }

  async function guardarHora() {
    const h = horaInput.trim()
    if (!h || h === turno.hora) { setEditandoHora(false); setHoraInput(turno.hora || ''); return }
    setLoadingH(true)
    await onCambiarHora(turno, h)
    setEditandoHora(false)
    setLoadingH(false)
  }

  function pedirAnular() {
    if (!window.confirm('¿Anular esta sesión? Se devuelve al plan/pack y se anula el pago en Caja si lo hubo. Queda registrada, no se borra.')) return
    setModalAnular(true)
  }

  async function confirmarAnular(motivo) {
    setModalAnular(false)
    setAnulando(true)
    await onAnular(turno, motivo)
    setAnulando(false)
  }

  if (turno.anulado) {
    return (
      <tr style={{ opacity: .5, textDecoration: 'line-through' }}>
        <td>{fmtFecha(turno.fecha)}</td>
        <td>{turno.hora || '—'}</td>
        <td>{turno.kinesiologoNombre}</td>
        <td>{turno.nroSesion || '—'}</td>
        <td style={{ textDecoration: 'none' }}>
          <span className="badge br" title={`${turno.motivoAnulacion} — ${turno.anuladoPorNombre}, ${fmtFecha(turno.anuladoFecha)}`}>Anulada</span>
        </td>
      </tr>
    )
  }

  return (
    <tr style={turno.autorizado === false ? { background: 'rgba(220,53,69,0.06)' } : undefined}>
      <td style={turno.autorizado === false ? { color: 'var(--ro)' } : undefined}>{fmtFecha(turno.fecha)}</td>
      <td>
        {editandoHora ? (
          <input autoFocus type="text" value={horaInput}
            onChange={e => setHoraInput(e.target.value)}
            onBlur={guardarHora}
            onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') { setHoraInput(turno.hora || ''); setEditandoHora(false) } }}
            disabled={loadingH} placeholder="HH:MM"
            style={{ fontSize: 12, padding: '3px 6px', width: 60, border: '1px solid var(--az)', borderRadius: 6 }} />
        ) : (
          <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
            <span>{turno.hora || '—'}</span>
            <button className="btn bs bsm" style={{ fontSize: 10, padding: '2px 6px' }}
              onClick={() => { setHoraInput(turno.hora || ''); setEditandoHora(true) }} title="Corregir la hora real de la sesión">✎</button>
          </div>
        )}
      </td>
      <td>
        {editandoKine ? (
          <select autoFocus defaultValue={turno.kinesiologoId}
            onChange={e => cambiarKine(e.target.value)}
            onBlur={() => setEditandoKine(false)}
            disabled={loadingK}
            style={{ fontSize: 12, padding: '3px 6px', border: '1px solid var(--az)', borderRadius: 6 }}>
            <option value="">Seleccioná...</option>
            {kines.map(k => <option key={k.id} value={k.id}>{k.apellido} {k.nombre}</option>)}
          </select>
        ) : (
          <div className="row" style={{ gap: 4 }}>
            <span>{turno.kinesiologoNombre}</span>
            <button className="btn bs bsm" style={{ fontSize: 10, padding: '2px 6px' }}
              onClick={() => setEditandoKine(true)} title="Cambiar kinesiológo">✎</button>
          </div>
        )}
      </td>
      <td>
        {turno.autorizado === false
          ? <span className="badge br" title="Se descuenta del plan cuando se cargue la autorización">No autorizado</span>
          : (turno.nroSesion || '—')
        }
      </td>
      <td>
        {modalLiquidar && (
          <ModalPago soloPago onConfirmar={liquidar} onCancelar={() => setModalLiquidar(false)} />
        )}
        {modalAnular && (
          <ModalMotivo titulo="Anular sesión"
            resumen={`${fmtFecha(turno.fecha)} — ${turno.kinesiologoNombre}`}
            onConfirmar={confirmarAnular} onCancelar={() => setModalAnular(false)} />
        )}
        {turno.asistencia === 'asistio' && (
          <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
            <span className="badge bg">Asistió</span>
            {turno.pagado === true && (
              <span className="badge bg" title={turno.pagadoConPack ? 'Cubierto por pack de copagos' : (turno.transferenciaA ? `${turno.medioPago} — a ${turno.transferenciaA}` : turno.medioPago)}>
                {turno.pagadoConPack ? 'Pack' : `Pagó ${turno.monto ? fmtMonto(turno.monto) : ''}`}
              </span>
            )}
            {turno.pagado === false && <span className="badge ba">Debe</span>}
            {turno.pagado === false && (
              <button className="btn bs bsm" style={{ fontSize: 10, padding: '2px 6px' }}
                onClick={() => setModalLiquidar(true)} disabled={liquidando}>
                {liquidando ? '...' : 'Marcar pagada'}
              </button>
            )}
            <button className="btn bs bsm" style={{ fontSize: 10, padding: '2px 6px', color: 'var(--ro)' }}
              onClick={pedirAnular} disabled={anulando} title="Anular sesión">{anulando ? '...' : 'Anular'}</button>
          </div>
        )}
        {turno.asistencia === 'falto' && <span className="badge br">Faltó</span>}
        {(!turno.asistencia || turno.asistencia === 'pendiente') && (
          <div className="row" style={{ gap: 4 }}>
            <span className="badge bk">Pendiente</span>
            <button className="btn bs bsm" style={{ fontSize: 10, padding: '2px 6px', color: 'var(--ro)' }}
              onClick={pedirAnular} disabled={anulando} title="Anular turno">{anulando ? '...' : 'Anular'}</button>
          </div>
        )}
      </td>
    </tr>
  )
}

export default function FichaPaciente() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { user, perfil } = useAuth()
  const { getKines, invalidarPacs } = useCache()
  const [pac, setPac]             = useState(null)
  const [turnos, setTurnos]       = useState([])
  const [kines, setKines]         = useState([])
  const [carg, setCarg]           = useState(true)
  const [kineSelId, setKineSelId] = useState('')
  const [registrando, setRegistrando] = useState(false)
  const [exito, setExito]         = useState(false)
  const [modalToken, setModalToken] = useState(false)
  const [eliminando, setEliminando] = useState(false)
  const [kineRefNombre, setKineRefNombre] = useState(null)
  const [modoRegistro, setModoRegistro] = useState('normal')
  const [fechaRegistro, setFechaRegistro] = useState(hoy())
  const [modalPago, setModalPago] = useState(false)
  const [modalPack, setModalPack] = useState(false)
  const [modalEditarPack, setModalEditarPack] = useState(false)
  const [senasActivas, setSenasActivas] = useState([])

  useEffect(() => {
    async function cargar() {
      const [snap, k, tsSnap, senasSnap] = await Promise.all([
        getDoc(doc(db,'pacientes',id)),
        getKines(),
        getDocs(query(collection(db,'turnos'), where('pacienteId','==',id), orderBy('fecha','desc'))),
        getDocs(query(collection(db,'senas'), where('pacienteId','==',id), where('estado','==','activa')))
      ])
      if (!snap.exists()) { navigate('/pacientes'); return }
      const p = { id: snap.id, ...snap.data() }
      setPac(p); setKines(k)
      setTurnos(tsSnap.docs.map(d => ({ id: d.id, ...d.data() })))
      setSenasActivas(senasSnap.docs.map(d => ({ id: d.id, ...d.data() })).filter(s => !s.anulado))

      const refId = p.plan?.kinesiologoRef || p.kinesiologoRef
      if (refId) {
        const enCache = k.find(x => x.id === refId)
        if (enCache) setKineRefNombre(`${enCache.apellido} ${enCache.nombre}`)
        else {
          const rSnap = await getDoc(doc(db,'kinesiologos',refId))
          setKineRefNombre(rSnap.exists() ? `${rSnap.data().apellido} ${rSnap.data().nombre}` : null)
        }
      }
      // Preseleccionar el kinesiológo referente del plan; si no está activo o no hay, el primero de la lista
      if (refId && k.some(x => x.id === refId)) setKineSelId(refId)
      else if (k.length > 0) setKineSelId(k[0].id)
      setCarg(false)
    }
    cargar()
  }, [id])

  // Intento de registrar sesión — verifica si necesita token primero
  function intentarRegistrar() {
    if (!kineSelId) return alert('Seleccioná un kinesiológo')
    if (!fechaRegistro) return alert('Seleccioná una fecha')
    setModoRegistro('normal')
    if (necesitaToken(pac.obraSocial)) setModalToken(true) // mostrar recordatorio
    else procesarCopagoYRegistrar('normal')
  }

  // Registro de asistencia sin sesiones autorizadas todavía — requiere confirmación explícita
  function intentarRegistrarSinAutorizacion() {
    if (!kineSelId) return alert('Seleccioná un kinesiológo')
    if (!fechaRegistro) return alert('Seleccioná una fecha')
    if (!window.confirm('Este paciente todavía no tiene sesiones autorizadas. ¿Registrar la asistencia igual como NO AUTORIZADA? Se descontará del plan apenas se cargue la autorización.')) return
    setModoRegistro('sinAutorizacion')
    if (necesitaToken(pac.obraSocial)) setModalToken(true)
    else procesarCopagoYRegistrar('sinAutorizacion')
  }

  // Después de confirmar el recordatorio de token, sigue con el copago (si aplica) o registra directo
  function confirmarToken() {
    setModalToken(false)
    procesarCopagoYRegistrar(modoRegistro)
  }

  // Si el paciente requiere copago: usa el crédito del pack si tiene, si no pregunta pagó/debe.
  // Si no requiere copago, registra directo.
  function procesarCopagoYRegistrar(modo) {
    const registrar = (pagoInfo) => modo === 'sinAutorizacion' ? registrarSesionSinAutorizacion(pagoInfo) : registrarSesion(pagoInfo)
    if (!requiereCopagoFn(pac)) return registrar()
    if (tieneCreditoCopago(pac)) return registrar({ pagado: true, usoPack: true })
    setModalPago(true)
  }

  async function registrarSesion(pagoInfo = null) {
    setModalToken(false)
    setModalPago(false)
    setRegistrando(true)
    try {
      const kine = kines.find(k => k.id === kineSelId)
      const fechaStr = fechaRegistro || hoy()
      const horaStr = horaActual()
      const nuevasUsadas = (pac.plan?.sesionesUsadas || 0) + 1
      const turnoData = {
        fecha: fechaStr, hora: horaStr,
        pacienteId: id,
        pacienteNombre: pac.nombre, pacienteApellido: pac.apellido,
        pacienteDni: pac.dni || '', obraSocial: pac.obraSocial || '',
        kinesiologoId: kineSelId,
        kinesiologoNombre: kine.apellido + ' ' + kine.nombre,
        nroSesion: nuevasUsadas,
        asistencia: 'asistio', asistenciaTs: serverTimestamp(),
        creadoPor: user.uid,
        creadoPorNombre: perfil.apellido + ' ' + perfil.nombre,
        ts: serverTimestamp()
      }
      let nuevoCopagoUsadas = null
      if (pagoInfo?.usoPack) {
        turnoData.pagado = true
        turnoData.pagadoConPack = true
        nuevoCopagoUsadas = (pac.copagoPlan?.sesionesUsadas || 0) + 1
      } else if (pagoInfo) {
        turnoData.pagado = pagoInfo.pagado
        turnoData.monto = pagoInfo.pagado ? pagoInfo.monto : null
        turnoData.medioPago = pagoInfo.pagado ? pagoInfo.medioPago : null
        turnoData.transferenciaA = pagoInfo.pagado ? (pagoInfo.transferenciaA || null) : null
      }
      const batch = writeBatch(db)
      const turnoRef = doc(collection(db,'turnos'))
      batch.set(turnoRef, turnoData)
      batch.update(doc(db,'pacientes',id), {
        'plan.sesionesUsadas': nuevasUsadas,
        ...(nuevoCopagoUsadas !== null ? { 'copagoPlan.sesionesUsadas': nuevoCopagoUsadas } : {})
      })
      await batch.commit()
      if (pagoInfo?.pagado && !pagoInfo.usoPack) {
        await agregarMovimientoCaja({
          tipo: pagoInfo.medioPago === 'transferencia' ? 'entrada-transferencia' : 'entrada-efectivo',
          descripcion: `Copago — ${pac.apellido} ${pac.nombre}`,
          importe: pagoInfo.monto,
          kineId: kineSelId,
          profesionalNombre: kine.apellido + ' ' + kine.nombre,
          transferenciaA: pagoInfo.medioPago === 'transferencia' ? (pagoInfo.transferenciaA || null) : null,
          cargadoPor: user.uid,
          cargadoPorNombre: perfil.apellido + ' ' + perfil.nombre,
          fecha: hoy(), hora: horaStr,
          turnoId: turnoRef.id
        })
        await updateDoc(doc(db,'turnos',turnoRef.id), { cajaMovMes: mesActual() })
      }
      const nuevoT = {
        id: turnoRef.id, fecha: fechaStr, hora: horaStr,
        kinesiologoId: kineSelId,
        kinesiologoNombre: kine.apellido + ' ' + kine.nombre,
        nroSesion: nuevasUsadas, asistencia: 'asistio',
        ...(pagoInfo ? { pagado: turnoData.pagado, monto: turnoData.monto, medioPago: turnoData.medioPago, transferenciaA: turnoData.transferenciaA, pagadoConPack: turnoData.pagadoConPack,
          cajaMovMes: (pagoInfo.pagado && !pagoInfo.usoPack) ? mesActual() : undefined } : {})
      }
      setTurnos(prev => [...prev, nuevoT].sort((a,b) => (b.fecha||'').localeCompare(a.fecha||'')))
      setPac(prev => ({
        ...prev, plan: { ...prev.plan, sesionesUsadas: nuevasUsadas },
        ...(nuevoCopagoUsadas !== null ? { copagoPlan: { ...prev.copagoPlan, sesionesUsadas: nuevoCopagoUsadas } } : {})
      }))
      invalidarPacs()
      setFechaRegistro(hoy())
      setExito(true)
      setTimeout(() => setExito(false), 3000)
    } catch(err) { console.error(err); alert('Error al registrar') }
    setRegistrando(false)
  }

  // Registra asistencia sin plan/sesiones autorizadas — queda marcada en rojo hasta que se cargue el plan
  async function registrarSesionSinAutorizacion(pagoInfo = null) {
    setModalToken(false)
    setModalPago(false)
    setRegistrando(true)
    try {
      const kine = kines.find(k => k.id === kineSelId)
      const fechaStr = fechaRegistro || hoy()
      const horaStr = horaActual()
      const turnoData = {
        fecha: fechaStr, hora: horaStr,
        pacienteId: id,
        pacienteNombre: pac.nombre, pacienteApellido: pac.apellido,
        pacienteDni: pac.dni || '', obraSocial: pac.obraSocial || '',
        kinesiologoId: kineSelId,
        kinesiologoNombre: kine.apellido + ' ' + kine.nombre,
        nroSesion: null,
        autorizado: false,
        asistencia: 'asistio', asistenciaTs: serverTimestamp(),
        creadoPor: user.uid,
        creadoPorNombre: perfil.apellido + ' ' + perfil.nombre,
        ts: serverTimestamp()
      }
      let nuevoCopagoUsadas = null
      if (pagoInfo?.usoPack) {
        turnoData.pagado = true
        turnoData.pagadoConPack = true
        nuevoCopagoUsadas = (pac.copagoPlan?.sesionesUsadas || 0) + 1
      } else if (pagoInfo) {
        turnoData.pagado = pagoInfo.pagado
        turnoData.monto = pagoInfo.pagado ? pagoInfo.monto : null
        turnoData.medioPago = pagoInfo.pagado ? pagoInfo.medioPago : null
        turnoData.transferenciaA = pagoInfo.pagado ? (pagoInfo.transferenciaA || null) : null
      }
      const nuevoRef = await addDoc(collection(db,'turnos'), turnoData)
      if (nuevoCopagoUsadas !== null) {
        await updateDoc(doc(db,'pacientes',id), { 'copagoPlan.sesionesUsadas': nuevoCopagoUsadas })
      }
      if (pagoInfo?.pagado && !pagoInfo.usoPack) {
        await agregarMovimientoCaja({
          tipo: pagoInfo.medioPago === 'transferencia' ? 'entrada-transferencia' : 'entrada-efectivo',
          descripcion: `Copago — ${pac.apellido} ${pac.nombre}`,
          importe: pagoInfo.monto,
          kineId: kineSelId,
          profesionalNombre: kine.apellido + ' ' + kine.nombre,
          transferenciaA: pagoInfo.medioPago === 'transferencia' ? (pagoInfo.transferenciaA || null) : null,
          cargadoPor: user.uid,
          cargadoPorNombre: perfil.apellido + ' ' + perfil.nombre,
          fecha: hoy(), hora: horaStr,
          turnoId: nuevoRef.id
        })
        await updateDoc(doc(db,'turnos',nuevoRef.id), { cajaMovMes: mesActual() })
      }
      const nuevoT = {
        id: nuevoRef.id, fecha: fechaStr, hora: horaStr,
        kinesiologoId: kineSelId,
        kinesiologoNombre: kine.apellido + ' ' + kine.nombre,
        nroSesion: null, autorizado: false, asistencia: 'asistio',
        ...(pagoInfo ? { pagado: turnoData.pagado, monto: turnoData.monto, medioPago: turnoData.medioPago, transferenciaA: turnoData.transferenciaA, pagadoConPack: turnoData.pagadoConPack,
          cajaMovMes: (pagoInfo.pagado && !pagoInfo.usoPack) ? mesActual() : undefined } : {})
      }
      setTurnos(prev => [...prev, nuevoT].sort((a,b) => (b.fecha||'').localeCompare(a.fecha||'')))
      if (nuevoCopagoUsadas !== null) {
        setPac(prev => ({ ...prev, copagoPlan: { ...prev.copagoPlan, sesionesUsadas: nuevoCopagoUsadas } }))
      }
      setFechaRegistro(hoy())
      setExito(true)
      setTimeout(() => setExito(false), 3000)
    } catch(err) { console.error(err); alert('Error al registrar') }
    setRegistrando(false)
  }

  // Paciente particular — si tiene crédito de un pack cargado (pagó varias sesiones
  // juntas), lo consume solo sin volver a preguntar. Si no, abre el modal para elegir
  // si pagó esta sesión sola o queda debiendo
  function intentarRegistrarParticular() {
    if (!kineSelId) return alert('Seleccioná un kinesiológo')
    if (!fechaRegistro) return alert('Seleccioná una fecha')
    if (tieneCreditoCopago(pac)) { registrarSesionParticularConPack(); return }
    setModoRegistro('particular')
    setModalPago(true)
  }

  // Registra la sesión de un paciente particular consumiendo crédito de un pack ya
  // pagado — no genera un movimiento nuevo en Caja, ya se cargó entero al pagar el pack
  async function registrarSesionParticularConPack() {
    setRegistrando(true)
    try {
      const kine = kines.find(k => k.id === kineSelId)
      const fechaStr = fechaRegistro || hoy()
      const horaStr = horaActual()
      const nuevoCopagoUsadas = (pac.copagoPlan?.sesionesUsadas || 0) + 1
      const turnoData = {
        fecha: fechaStr, hora: horaStr,
        pacienteId: id,
        pacienteNombre: pac.nombre, pacienteApellido: pac.apellido,
        pacienteDni: pac.dni || '',
        kinesiologoId: kineSelId,
        kinesiologoNombre: kine.apellido + ' ' + kine.nombre,
        nroSesion: null,
        asistencia: 'asistio', asistenciaTs: serverTimestamp(),
        pagado: true, pagadoConPack: true,
        creadoPor: user.uid,
        creadoPorNombre: perfil.apellido + ' ' + perfil.nombre,
        ts: serverTimestamp()
      }
      const nuevoRef = await addDoc(collection(db,'turnos'), turnoData)
      await updateDoc(doc(db,'pacientes',id), { 'copagoPlan.sesionesUsadas': nuevoCopagoUsadas })
      const nuevoT = {
        id: nuevoRef.id, fecha: fechaStr, hora: horaStr,
        kinesiologoId: kineSelId, kinesiologoNombre: kine.apellido + ' ' + kine.nombre,
        nroSesion: null, asistencia: 'asistio', pagado: true, pagadoConPack: true
      }
      setTurnos(prev => [...prev, nuevoT].sort((a,b) => (b.fecha||'').localeCompare(a.fecha||'')))
      setPac(prev => ({ ...prev, copagoPlan: { ...prev.copagoPlan, sesionesUsadas: nuevoCopagoUsadas } }))
      setFechaRegistro(hoy())
      setExito(true)
      setTimeout(() => setExito(false), 3000)
    } catch(err) { console.error(err); alert('Error al registrar') }
    setRegistrando(false)
  }

  async function registrarSesionParticular(pagoInfo) {
    setModalPago(false)
    setRegistrando(true)
    try {
      const kine = kines.find(k => k.id === kineSelId)
      const fechaStr = fechaRegistro || hoy()
      const horaStr = horaActual()
      const nuevoRef = await addDoc(collection(db,'turnos'), {
        fecha: fechaStr, hora: horaStr,
        pacienteId: id,
        pacienteNombre: pac.nombre, pacienteApellido: pac.apellido,
        pacienteDni: pac.dni || '',
        kinesiologoId: kineSelId,
        kinesiologoNombre: kine.apellido + ' ' + kine.nombre,
        nroSesion: null,
        asistencia: 'asistio', asistenciaTs: serverTimestamp(),
        pagado: pagoInfo.pagado,
        monto: pagoInfo.pagado ? pagoInfo.monto : null,
        medioPago: pagoInfo.pagado ? pagoInfo.medioPago : null,
        transferenciaA: pagoInfo.pagado ? (pagoInfo.transferenciaA || null) : null,
        creadoPor: user.uid,
        creadoPorNombre: perfil.apellido + ' ' + perfil.nombre,
        ts: serverTimestamp()
      })
      if (pagoInfo.pagado) {
        await agregarMovimientoCaja({
          tipo: pagoInfo.medioPago === 'transferencia' ? 'entrada-transferencia' : 'entrada-efectivo',
          descripcion: `Sesión particular — ${pac.apellido} ${pac.nombre}`,
          importe: pagoInfo.monto,
          kineId: kineSelId,
          profesionalNombre: kine.apellido + ' ' + kine.nombre,
          transferenciaA: pagoInfo.medioPago === 'transferencia' ? (pagoInfo.transferenciaA || null) : null,
          cargadoPor: user.uid,
          cargadoPorNombre: perfil.apellido + ' ' + perfil.nombre,
          fecha: hoy(),
          hora: horaStr,
          turnoId: nuevoRef.id
        })
        await updateDoc(doc(db,'turnos',nuevoRef.id), { cajaMovMes: mesActual() })
      }
      const nuevoT = {
        id: nuevoRef.id, fecha: fechaStr, hora: horaStr,
        kinesiologoId: kineSelId,
        kinesiologoNombre: kine.apellido + ' ' + kine.nombre,
        nroSesion: null, asistencia: 'asistio',
        pagado: pagoInfo.pagado, monto: pagoInfo.pagado ? pagoInfo.monto : null, medioPago: pagoInfo.pagado ? pagoInfo.medioPago : null,
        transferenciaA: pagoInfo.pagado ? (pagoInfo.transferenciaA || null) : null,
        cajaMovMes: pagoInfo.pagado ? mesActual() : undefined
      }
      setTurnos(prev => [...prev, nuevoT].sort((a,b) => (b.fecha||'').localeCompare(a.fecha||'')))
      setFechaRegistro(hoy())
      setExito(true)
      setTimeout(() => setExito(false), 3000)
    } catch(err) { console.error(err); alert('Error al registrar') }
    setRegistrando(false)
  }

  // Salda una sesión (particular o copago) que había quedado marcada como "Debe"
  async function marcarComoPagada(turno, pagoInfo) {
    try {
      const kine = kines.find(k => k.id === turno.kinesiologoId)
      const mesMov = mesActual()
      const transferenciaA = pagoInfo.medioPago === 'transferencia' ? (pagoInfo.transferenciaA || null) : null
      await updateDoc(doc(db,'turnos',turno.id), {
        pagado: true, monto: pagoInfo.monto, medioPago: pagoInfo.medioPago, transferenciaA, cajaMovMes: mesMov
      })
      const esCopago = turno.nroSesion != null || turno.autorizado === false
      await agregarMovimientoCaja({
        tipo: pagoInfo.medioPago === 'transferencia' ? 'entrada-transferencia' : 'entrada-efectivo',
        descripcion: `${esCopago ? 'Copago' : 'Sesión particular'} — ${pac.apellido} ${pac.nombre}`,
        importe: pagoInfo.monto,
        kineId: turno.kinesiologoId || null,
        profesionalNombre: kine ? kine.apellido + ' ' + kine.nombre : turno.kinesiologoNombre,
        transferenciaA,
        cargadoPor: user.uid,
        cargadoPorNombre: perfil.apellido + ' ' + perfil.nombre,
        fecha: hoy(),
        hora: horaActual(),
        turnoId: turno.id
      })
      setTurnos(prev => prev.map(t => t.id === turno.id ? { ...t, pagado: true, monto: pagoInfo.monto, medioPago: pagoInfo.medioPago, transferenciaA, cajaMovMes: mesMov } : t))
    } catch(err) { console.error(err); alert('Error al registrar el pago') }
  }

  // Carga un pack de copagos prepago — si ya tenía uno con crédito, lo extiende en vez de pisarlo.
  // Si el paciente venía con sesiones sueltas marcadas "Debe" (vino y no pagó todavía),
  // el pack nuevo las salda primero con el crédito recién cargado, de más viejas a más
  // nuevas, en vez de dejarlas sueltas esperando un cobro aparte. Para PAMI además
  // cuentan las que hayan quedado "sin autorizar" (autorizado:false) — ese estado es
  // de antes de que existiera el modelo de packs y no tiene sentido para PAMI, que no
  // maneja autorización de plan. Para el resto (obra social con copago) no se toca
  // "autorizado": ahí sí es un estado real, separado del pago del copago.
  async function cargarPackCopago(sesiones, montoTotal, medioPago, transferenciaA = null) {
    try {
      const pamiPac = esPacientePami(pac)
      const previo = pac.copagoPlan || { sesionesTotal: 0, sesionesUsadas: 0 }
      const sesionesUsadasPrevias = previo.sesionesUsadas || 0
      const disponibles = (previo.sesionesTotal + sesiones) - sesionesUsadasPrevias
      const deuda = turnos.filter(t => !t.anulado && t.asistencia === 'asistio' && t.pagado !== true &&
        (pamiPac || t.pagado === false))
        .sort((a,b) => (a.fecha||'').localeCompare(b.fecha||''))
      const aSaldar = deuda.slice(0, Math.max(0, disponibles))

      const nuevoPlan = { sesionesTotal: previo.sesionesTotal + sesiones, sesionesUsadas: sesionesUsadasPrevias + aSaldar.length, medioPago, fecha: hoy() }

      const batch = writeBatch(db)
      batch.update(doc(db,'pacientes',id), { copagoPlan: nuevoPlan })
      aSaldar.forEach(t => {
        batch.update(doc(db,'turnos',t.id), pamiPac
          ? { pagado: true, pagadoConPack: true, autorizado: true }
          : { pagado: true, pagadoConPack: true })
      })
      await batch.commit()

      await agregarMovimientoCaja({
        tipo: medioPago === 'transferencia' ? 'entrada-transferencia' : 'entrada-efectivo',
        descripcion: `Pack de ${sesiones} ${esParticular ? 'sesiones' : 'copagos'} — ${pac.apellido} ${pac.nombre}`,
        importe: montoTotal,
        kineId: null, profesionalNombre: null,
        transferenciaA: medioPago === 'transferencia' ? transferenciaA : null,
        cargadoPor: user.uid, cargadoPorNombre: `${perfil.apellido} ${perfil.nombre}`,
        fecha: hoy(), hora: horaActual()
      })
      await escribirLog(user.uid, `${perfil.apellido} ${perfil.nombre}`, 'Cargó pack de copagos',
        `${sesiones} sesiones — ${fmtMonto(montoTotal)} — ${pac.apellido} ${pac.nombre}`
        + (aSaldar.length > 0 ? ` — saldó ${aSaldar.length} sesión${aSaldar.length>1?'es':''} adeudada${aSaldar.length>1?'s':''}` : ''))
      if (aSaldar.length > 0) {
        const idsSaldados = new Set(aSaldar.map(t => t.id))
        setTurnos(prev => prev.map(t => idsSaldados.has(t.id)
          ? { ...t, pagado: true, pagadoConPack: true, ...(pamiPac ? { autorizado: true } : {}) }
          : t))
      }
      setPac(prev => ({ ...prev, copagoPlan: nuevoPlan }))
      setModalPack(false)
      return nuevoPlan
    } catch(err) { console.error(err); alert('Error al guardar el pack'); return null }
  }

  // Corrige a mano el total/usadas del pack — no toca Caja, solo el número guardado
  async function editarPack(nuevoTotal, nuevoUsadas) {
    try {
      const nuevoPlan = { ...pac.copagoPlan, sesionesTotal: nuevoTotal, sesionesUsadas: nuevoUsadas }
      await updateDoc(doc(db,'pacientes',id), { copagoPlan: nuevoPlan })
      await escribirLog(user.uid, `${perfil.apellido} ${perfil.nombre}`, 'Corrigió pack de copagos',
        `${pac.apellido} ${pac.nombre} — ahora ${nuevoUsadas}/${nuevoTotal}`)
      setPac(prev => ({ ...prev, copagoPlan: nuevoPlan }))
      setModalEditarPack(false)
    } catch(err) { console.error(err); alert('Error al guardar') }
  }

  // Registra una sesión de un paciente PAMI — funciona como particular (sin plan,
  // nunca se archiva) pero siempre se paga consumiendo un pack prepago de sesiones.
  // Si no queda crédito en el pack, primero pide cargar uno nuevo (de la cantidad que sea).
  async function registrarSesionPami(pagoInfo, planOverride = null) {
    setModalPack(false)
    setRegistrando(true)
    try {
      const kine = kines.find(k => k.id === kineSelId)
      const fechaStr = fechaRegistro || hoy()
      const horaStr = horaActual()
      const planBase = planOverride || pac.copagoPlan
      const nuevoCopagoUsadas = (planBase?.sesionesUsadas || 0) + 1
      const turnoData = {
        fecha: fechaStr, hora: horaStr,
        pacienteId: id,
        pacienteNombre: pac.nombre, pacienteApellido: pac.apellido,
        pacienteDni: pac.dni || '', obraSocial: pac.obraSocial || '',
        kinesiologoId: kineSelId,
        kinesiologoNombre: kine.apellido + ' ' + kine.nombre,
        nroSesion: null,
        asistencia: 'asistio', asistenciaTs: serverTimestamp(),
        pagado: true, pagadoConPack: true,
        creadoPor: user.uid,
        creadoPorNombre: perfil.apellido + ' ' + perfil.nombre,
        ts: serverTimestamp()
      }
      const nuevoRef = await addDoc(collection(db,'turnos'), turnoData)
      await updateDoc(doc(db,'pacientes',id), { 'copagoPlan.sesionesUsadas': nuevoCopagoUsadas })
      const nuevoT = {
        id: nuevoRef.id, fecha: fechaStr, hora: horaStr,
        kinesiologoId: kineSelId, kinesiologoNombre: kine.apellido + ' ' + kine.nombre,
        nroSesion: null, asistencia: 'asistio', pagado: true, pagadoConPack: true
      }
      setTurnos(prev => [...prev, nuevoT].sort((a,b) => (b.fecha||'').localeCompare(a.fecha||'')))
      setPac(prev => ({ ...prev, copagoPlan: { ...(planOverride || prev.copagoPlan), sesionesUsadas: nuevoCopagoUsadas } }))
      setFechaRegistro(hoy())
      setExito(true)
      setTimeout(() => setExito(false), 3000)
    } catch(err) { console.error(err); alert('Error al registrar') }
    setRegistrando(false)
  }

  // Intenta registrar sesión de paciente PAMI — si tiene crédito de pack lo consume solo,
  // si no, primero pide cargar un pack nuevo
  function intentarRegistrarPami() {
    if (!kineSelId) return alert('Seleccioná un kinesiológo')
    if (!fechaRegistro) return alert('Seleccioná una fecha')
    setModoRegistro('pami')
    if (tieneCreditoCopago(pac)) registrarSesionPami({ pagado: true, usoPack: true })
    else setModalPack(true)
  }

  // Cuando se carga un pack en el contexto de "registrar sesión sin crédito", además
  // de cargar el pack registra de una la sesión que lo disparó, consumiendo 1 de ahí
  async function cargarPackYRegistrarPami(sesiones, montoTotal, medioPago, transferenciaA = null) {
    const nuevoPlan = await cargarPackCopago(sesiones, montoTotal, medioPago, transferenciaA)
    if (nuevoPlan) await registrarSesionPami({ pagado: true, usoPack: true }, nuevoPlan)
  }

  // Anula una sesión (no la borra) — revierte plan/pack, y anula el movimiento
  // de Caja que haya generado esa sesión puntual, si generó alguno
  async function anularTurno(turno, motivo) {
    try {
      const horaStr = horaActual()
      const updates = {
        anulado: true, anuladoPor: user.uid, anuladoPorNombre: `${perfil.apellido} ${perfil.nombre}`,
        anuladoFecha: hoy(), anuladoHora: horaStr, motivoAnulacion: motivo
      }
      const batch = writeBatch(db)
      batch.update(doc(db,'turnos',turno.id), updates)

      let nuevoPlanUsadas = null
      if (turno.asistencia === 'asistio' && pac.plan) {
        nuevoPlanUsadas = Math.max(0, (pac.plan?.sesionesUsadas || 0) - 1)
        batch.update(doc(db,'pacientes',id), { 'plan.sesionesUsadas': nuevoPlanUsadas })
      }
      let nuevoCopagoUsadas = null
      if (turno.pagadoConPack && pac.copagoPlan) {
        nuevoCopagoUsadas = Math.max(0, (pac.copagoPlan.sesionesUsadas || 0) - 1)
        batch.update(doc(db,'pacientes',id), { 'copagoPlan.sesionesUsadas': nuevoCopagoUsadas })
      }
      await batch.commit()

      if (turno.pagado === true && !turno.pagadoConPack) {
        await anularMovimientoCajaDeTurno(turno, user.uid, `${perfil.apellido} ${perfil.nombre}`)
      }

      await escribirLog(user.uid, `${perfil.apellido} ${perfil.nombre}`, 'Anuló sesión',
        `${fmtFecha(turno.fecha)} — ${pac.apellido} ${pac.nombre} — ${motivo}`)

      setTurnos(prev => prev.map(t => t.id === turno.id ? { ...t, ...updates } : t))
      if (nuevoPlanUsadas !== null) setPac(prev => ({ ...prev, plan: { ...prev.plan, sesionesUsadas: nuevoPlanUsadas } }))
      if (nuevoCopagoUsadas !== null) setPac(prev => ({ ...prev, copagoPlan: { ...prev.copagoPlan, sesionesUsadas: nuevoCopagoUsadas } }))
      invalidarPacs()
    } catch(err) { console.error(err); alert('Error al anular la sesión') }
  }

  async function cambiarKineTurno(turno, kineId) {
    try {
      const kine = kines.find(k => k.id === kineId)
      if (!kine) return
      await updateDoc(doc(db,'turnos',turno.id), {
        kinesiologoId: kineId,
        kinesiologoNombre: kine.apellido + ' ' + kine.nombre
      })
      setTurnos(prev => prev.map(t => t.id === turno.id
        ? { ...t, kinesiologoId: kineId, kinesiologoNombre: kine.apellido + ' ' + kine.nombre }
        : t
      ))
    } catch(err) { console.error(err); alert('Error al cambiar kinesiológo') }
  }

  // Reportes usa horaAsistencia (si existe) para decidir mañana/tarde, no "hora" —
  // se actualizan las dos para que la corrección se refleje ahí también
  async function cambiarHoraTurno(turno, nuevaHora) {
    try {
      const updates = { hora: nuevaHora }
      if (turno.asistencia === 'asistio') updates.horaAsistencia = nuevaHora
      await updateDoc(doc(db,'turnos',turno.id), updates)
      setTurnos(prev => prev.map(t => t.id === turno.id ? { ...t, ...updates } : t))
    } catch(err) { console.error(err); alert('Error al cambiar la hora') }
  }

  // Eliminar paciente — borra el doc (los turnos quedan como historial)
  async function eliminarPaciente() {
    if (!window.confirm(`¿Eliminar a ${pac.apellido} ${pac.nombre}? Esta acción no se puede deshacer.`)) return
    if (!window.confirm('Segunda confirmación: ¿estás seguro que querés eliminar este paciente?')) return
    setEliminando(true)
    try {
      await deleteDoc(doc(db,'pacientes',id))
      invalidarPacs()
      navigate('/pacientes')
    } catch(err) { console.error(err); alert('Error al eliminar') }
    setEliminando(false)
  }

  if (carg) return <div className="sc"><div className="sp" /></div>
  if (!pac) return null

  const { plan } = pac
  const est  = plan ? estadoPlan(plan) : 'sin-plan'
  const dias = plan?.fechaVencimiento ? diasHabilesRestantes(plan.fechaVencimiento) : null
  const ini  = ((pac.nombre?.[0]||'') + (pac.apellido?.[0]||'')).toUpperCase()
  const sesRestantes = plan ? (plan.sesionesTotal - (plan.sesionesUsadas || 0)) : null
  const conToken = necesitaToken(pac.obraSocial)
  const sinAutorizarCount = turnos.filter(t => t.autorizado === false && !t.anulado).length
  const excedido = plan && (plan.sesionesUsadas || 0) > plan.sesionesTotal
  const esParticular = esPacienteParticular(pac)
  const pami = esPacientePami(pac)
  const conCopago = requiereCopagoFn(pac) && !pami
  const sesionesAdeudadas = turnos.filter(t => t.pagado === false && !t.anulado)
  const totalAdeudado = sesionesAdeudadas.reduce((a,t) => a + (t.monto||0), 0)

  return (
    <div>
      {modalToken && (
        <ModalToken
          obraSocial={pac.obraSocial}
          onConfirmar={confirmarToken}
          onCancelar={() => setModalToken(false)}
        />
      )}
      {modalPago && (
        <ModalPago onConfirmar={(pagoInfo) => {
          if (modoRegistro === 'particular') registrarSesionParticular(pagoInfo)
          else if (modoRegistro === 'sinAutorizacion') registrarSesionSinAutorizacion(pagoInfo)
          else registrarSesion(pagoInfo)
        }} onCancelar={() => setModalPago(false)} />
      )}
      {modalPack && (
        <ModalPack onConfirmar={modoRegistro === 'pami' ? cargarPackYRegistrarPami : cargarPackCopago} onCancelar={() => setModalPack(false)} />
      )}
      {modalEditarPack && (
        <ModalEditarPack plan={pac.copagoPlan} onConfirmar={editarPack} onCancelar={() => setModalEditarPack(false)} />
      )}

      <div className="row" style={{ marginBottom: 20 }}>
        <button className="btn bs bsm" onClick={() => navigate('/pacientes')}>← Volver</button>
        <div className="ptitle" style={{ flex: 1 }}>Ficha de paciente</div>
        <button className="btn bs bsm" onClick={() => navigate(`/pacientes/${id}/editar`)}>
          Editar
        </button>
        <button className="btn bp bsm" onClick={() => navigate('/turnos/nuevo')}>+ Turno</button>
        <button className="btn bd bsm" onClick={eliminarPaciente} disabled={eliminando}>
          {eliminando ? 'Eliminando...' : 'Eliminar'}
        </button>
      </div>

      {est === 'por-vencer' && <div className="al ala">⚠ El plan vence en {dias} días hábiles.</div>}
      {est === 'vencido' && <div className="al alr">⚠ El plan está vencido.</div>}
      {conToken && (
        <div className="al alb">
          🔑 Este paciente tiene <strong>{pac.obraSocial}</strong> — recordá pedirle el <strong>token</strong> antes de cada sesión.
        </div>
      )}
      {senasActivas.length > 0 && (
        <div className="al ala">
          💰 Tiene {senasActivas.length > 1 ? `${senasActivas.length} señas activas` : 'una seña activa'} por <strong>{fmtMonto(senasActivas.reduce((a,s)=>a+(s.monto||0),0))}</strong>.{' '}
          <button className="btn bs bsm" onClick={() => navigate('/senas')}>Ver en Caja de señas</button>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 14 }}>
        <div className="card">
          <div className="row" style={{ marginBottom: 14 }}>
            <div className="av avl">{ini}</div>
            <div>
              <div style={{ fontSize: 16, fontWeight: 700 }}>{pac.apellido} {pac.nombre}</div>
              <div style={{ fontSize: 12, color: '#888' }}>DNI {pac.dni || '—'}</div>
            </div>
          </div>
          <div className="div" />
          <table style={{ width: '100%', fontSize: 13 }}>
            <tbody>
              <tr><td style={{ color:'#888', padding:'4px 0', width:'40%' }}>Teléfono</td><td style={{ padding:'4px 0' }}>{pac.telefono||'—'}</td></tr>
              <tr><td style={{ color:'#888', padding:'4px 0' }}>Obra social</td><td style={{ padding:'4px 0' }}>{pac.obraSocial?<span className="badge bb">{pac.obraSocial}</span>:'—'}</td></tr>
              <tr><td style={{ color:'#888', padding:'4px 0' }}>N° afiliado</td><td style={{ padding:'4px 0' }}>{pac.nroAfiliado||'—'}</td></tr>
              <tr><td style={{ color:'#888', padding:'4px 0' }}>Diagnóstico</td><td style={{ padding:'4px 0' }}>{pac.diagnostico||'—'}</td></tr>
              <tr><td style={{ color:'#888', padding:'4px 0' }}>Orden médica</td><td style={{ padding:'4px 0' }}>
                {pac.ordenFecha
                  ? <>{fmtFecha(pac.ordenFecha)}{pac.ordenDetalle ? ' — '+pac.ordenDetalle : ''}</>
                  : <span style={{ color:'var(--na)' }}>Sin orden entregada todavía</span>
                }
              </td></tr>
              {pac.observaciones && <tr><td style={{ color:'#888', padding:'4px 0' }}>Obs.</td><td style={{ padding:'4px 0' }}>{pac.observaciones}</td></tr>}
            </tbody>
          </table>
        </div>

        <div className="card">
          <div className="card-title">{(esParticular || pami) ? 'Cuenta corriente' : 'Estado del plan'}</div>
          {esParticular ? (
            <>
              <div className="row" style={{ justifyContent:'space-between', marginBottom:6 }}>
                <div style={{ fontSize:12, color:'#888', fontWeight:600 }}>Pack de sesiones prepagas</div>
                <div className="row" style={{ gap:4 }}>
                  {pac.copagoPlan && <button className="btn bs bsm" onClick={() => setModalEditarPack(true)}>Editar</button>}
                  <button className="btn bs bsm" onClick={() => setModalPack(true)}>+ Cargar pack</button>
                </div>
              </div>
              {pac.copagoPlan ? (
                <div style={{ fontSize:13, marginBottom:10 }}>
                  <strong>{pac.copagoPlan.sesionesUsadas||0}/{pac.copagoPlan.sesionesTotal}</strong> sesiones usadas
                  {!tieneCreditoCopago(pac) && <span style={{ color:'var(--na)' }}> — agotado, cargá un pack nuevo</span>}
                </div>
              ) : (
                <div style={{ color:'#888', fontSize:13, marginBottom:10 }}>
                  Sin pack cargado — se paga sesión por sesión. Si paga varias juntas, cargalas acá para que coincida con Caja.
                </div>
              )}
              {sesionesAdeudadas.length === 0 ? (
                <div style={{ color:'#888', fontSize:13 }}>Sin sesiones adeudadas.</div>
              ) : (
                <div className="al alr" style={{ marginBottom:0 }}>
                  ⚠ {sesionesAdeudadas.length} sesión{sesionesAdeudadas.length>1?'es':''} adeudada{sesionesAdeudadas.length>1?'s':''} — {fmtMonto(totalAdeudado)}
                </div>
              )}
              <div style={{ fontSize:13, marginTop:10, paddingTop:10, borderTop:'1px solid #eee', color:'#888' }}>
                Kinesiológo referente: <strong style={{ color:'#333' }}>{kineRefNombre || '—'}</strong>
              </div>
            </>
          ) : pami ? (
            <>
              <div className="row" style={{ justifyContent:'space-between', marginBottom:6 }}>
                <div style={{ fontSize:12, color:'#888', fontWeight:600 }}>Pack de sesiones prepagas</div>
                <div className="row" style={{ gap:4 }}>
                  {pac.copagoPlan && <button className="btn bs bsm" onClick={() => setModalEditarPack(true)}>Editar</button>}
                  <button className="btn bs bsm" onClick={() => { setModoRegistro('pack'); setModalPack(true) }}>+ Cargar pack</button>
                </div>
              </div>
              {pac.copagoPlan ? (
                <div style={{ fontSize:13 }}>
                  <strong>{pac.copagoPlan.sesionesUsadas||0}/{pac.copagoPlan.sesionesTotal}</strong> sesiones usadas
                  {!tieneCreditoCopago(pac) && <span style={{ color:'var(--na)' }}> — agotado, cargá un pack nuevo</span>}
                </div>
              ) : (
                <div style={{ color:'#888', fontSize:13 }}>Sin pack cargado todavía.</div>
              )}
              <div style={{ fontSize:13, marginTop:10, paddingTop:10, borderTop:'1px solid #eee', color:'#888' }}>
                Kinesiológo referente: <strong style={{ color:'#333' }}>{kineRefNombre || '—'}</strong>
              </div>
            </>
          ) : (
            <>
              {!plan ? (
                <div style={{ color:'#888', fontSize:13 }}>
                  Sin plan cargado.{' '}
                  <button className="btn bs bsm" onClick={() => navigate(`/pacientes/${id}/editar`)}>Cargar plan</button>
                  {sinAutorizarCount > 0 && (
                    <div style={{ color:'var(--ro)', fontSize:12, marginTop:8 }}>
                      ⚠ {sinAutorizarCount} sesión{sinAutorizarCount>1?'es':''} sin autorizar registrada{sinAutorizarCount>1?'s':''} — se descuenta{sinAutorizarCount>1?'n':''} del plan al cargarlo.
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:10, marginBottom:12 }}>
                    <div className="met">
                      <div className="met-l">Sesiones</div>
                      <div style={{ fontSize:20, fontWeight:700, color: excedido ? 'var(--ro)' : 'var(--az)' }}>{plan.sesionesUsadas||0}/{plan.sesionesTotal}</div>
                      {excedido && <div style={{ fontSize:11, color:'var(--ro)' }}>{plan.sesionesUsadas - plan.sesionesTotal} de más</div>}
                    </div>
                    <div className="met">
                      <div className="met-l">Días hábiles</div>
                      <div style={{ fontSize:20, fontWeight:700, color: dias<=0?'var(--ro)':dias<=10?'var(--na)':'var(--ve)' }}>{dias??'—'}</div>
                    </div>
                  </div>
                  <table style={{ width:'100%', fontSize:13 }}>
                    <tbody>
                      <tr><td style={{ color:'#888', padding:'4px 0', width:'40%' }}>Inicio</td><td style={{ padding:'4px 0' }}>{fmtFecha(plan.fechaInicio)}</td></tr>
                      <tr><td style={{ color:'#888', padding:'4px 0' }}>Vencimiento</td><td style={{ padding:'4px 0' }}>{fmtFecha(plan.fechaVencimiento)}</td></tr>
                      <tr><td style={{ color:'#888', padding:'4px 0' }}>Kinesiológo referente</td><td style={{ padding:'4px 0' }}>{kineRefNombre || '—'}</td></tr>
                      <tr><td style={{ color:'#888', padding:'4px 0' }}>Estado</td><td style={{ padding:'4px 0' }}>
                        {est==='vencido'&&<span className="badge br">Vencido</span>}
                        {est==='por-vencer'&&<span className="badge ba">Por vencer</span>}
                        {est==='vigente'&&<span className="badge bg">Vigente</span>}
                      </td></tr>
                    </tbody>
                  </table>
                </>
              )}
              {conCopago && (
                <div style={{ marginTop:14, paddingTop:14, borderTop:'1px solid #eee' }}>
                  <div className="row" style={{ justifyContent:'space-between', marginBottom:6 }}>
                    <div style={{ fontSize:12, color:'#888', fontWeight:600 }}>Copagos</div>
                    <div className="row" style={{ gap:4 }}>
                      {pac.copagoPlan && <button className="btn bs bsm" onClick={() => setModalEditarPack(true)}>Editar</button>}
                      <button className="btn bs bsm" onClick={() => setModalPack(true)}>+ Cargar pack</button>
                    </div>
                  </div>
                  {pac.copagoPlan && (
                    <div style={{ fontSize:13, marginBottom:8 }}>
                      Pack: <strong>{pac.copagoPlan.sesionesUsadas||0}/{pac.copagoPlan.sesionesTotal}</strong> sesiones usadas
                      {!tieneCreditoCopago(pac) && <span style={{ color:'var(--na)' }}> — agotado</span>}
                    </div>
                  )}
                  {sesionesAdeudadas.length === 0 ? (
                    <div style={{ color:'#888', fontSize:13 }}>Sin copagos adeudados.</div>
                  ) : (
                    <div className="al alr" style={{ marginBottom:0 }}>
                      ⚠ {sesionesAdeudadas.length} copago{sesionesAdeudadas.length>1?'s':''} adeudado{sesionesAdeudadas.length>1?'s':''} — {fmtMonto(totalAdeudado)}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Registro sesión — paciente particular (paga por sesión) */}
      {esParticular && (
        <div className="card" style={{ marginBottom: 14, borderLeft: '3px solid var(--az)' }}>
          <div className="card-title" style={{ marginBottom: 10 }}>Registrar sesión</div>
          <div style={{ fontSize:12, color:'#888', marginBottom:10 }}>
            Paciente particular — al confirmar te pregunta si pagó (se carga solo en Caja) o si queda debiendo.
          </div>
          <div className="row" style={{ flexWrap:'wrap', gap:10 }}>
            <input type="date" value={fechaRegistro} max={hoy()} onChange={e => setFechaRegistro(e.target.value)}
              style={{ padding:'8px 12px', border:'1px solid #ddd', borderRadius:8, fontSize:13 }} />
            <select value={kineSelId} onChange={e => setKineSelId(e.target.value)}
              style={{ padding:'8px 12px', border:'1px solid #ddd', borderRadius:8, fontSize:13, flex:1, minWidth:200 }}>
              <option value="">Seleccioná kinesiológo...</option>
              {kines.map(k => <option key={k.id} value={k.id}>{k.apellido} {k.nombre}</option>)}
            </select>
            <button className="btn bp" onClick={intentarRegistrarParticular} disabled={registrando || !kineSelId || !fechaRegistro} style={{ minWidth:160 }}>
              {registrando ? 'Registrando...' : '✓ Marcar asistencia'}
            </button>
            {exito && <div className="badge bg" style={{ padding:'8px 14px', fontSize:13 }}>✓ Sesión registrada</div>}
          </div>
        </div>
      )}

      {/* Registro sesión — paciente PAMI (funciona como particular pero paga por packs) */}
      {pami && (
        <div className="card" style={{ marginBottom: 14, borderLeft: '3px solid var(--az)' }}>
          <div className="card-title" style={{ marginBottom: 10 }}>Registrar sesión</div>
          <div style={{ fontSize:12, color:'#888', marginBottom:10 }}>
            {tieneCreditoCopago(pac)
              ? `Tiene pack activo (${pac.copagoPlan.sesionesTotal - (pac.copagoPlan.sesionesUsadas||0)} restantes) — se descuenta solo, sin preguntar.`
              : 'No tiene pack con crédito — al confirmar te va a pedir cargar un pack nuevo antes de registrar.'}
          </div>
          <div className="row" style={{ flexWrap:'wrap', gap:10 }}>
            <input type="date" value={fechaRegistro} max={hoy()} onChange={e => setFechaRegistro(e.target.value)}
              style={{ padding:'8px 12px', border:'1px solid #ddd', borderRadius:8, fontSize:13 }} />
            <select value={kineSelId} onChange={e => setKineSelId(e.target.value)}
              style={{ padding:'8px 12px', border:'1px solid #ddd', borderRadius:8, fontSize:13, flex:1, minWidth:200 }}>
              <option value="">Seleccioná kinesiológo...</option>
              {kines.map(k => <option key={k.id} value={k.id}>{k.apellido} {k.nombre}</option>)}
            </select>
            <button className="btn bp" onClick={intentarRegistrarPami} disabled={registrando || !kineSelId || !fechaRegistro} style={{ minWidth:160 }}>
              {registrando ? 'Registrando...' : '✓ Marcar asistencia'}
            </button>
            {exito && <div className="badge bg" style={{ padding:'8px 14px', fontSize:13 }}>✓ Sesión registrada</div>}
          </div>
        </div>
      )}

      {/* Registro sin autorización — paciente sin plan cargado todavía */}
      {!esParticular && !pami && !plan && (
        <div className="card" style={{ marginBottom: 14, borderLeft: '3px solid var(--ro)' }}>
          <div className="card-title" style={{ marginBottom: 10 }}>Registrar sesión sin autorización</div>
          <div style={{ fontSize:13, color:'#666', marginBottom:10 }}>
            Este paciente todavía no tiene sesiones autorizadas. Podés registrar que asistió igual — queda marcado en <strong style={{ color:'var(--ro)' }}>rojo</strong> como no autorizado, y se descuenta automáticamente del plan cuando se cargue la autorización.
            {conCopago && (tieneCreditoCopago(pac)
              ? ` Además, tiene pack de copago activo — se descuenta solo, sin preguntar.`
              : ' Además, al confirmar te va a preguntar si pagó el copago.')}
          </div>
          <div className="row" style={{ flexWrap:'wrap', gap:10 }}>
            <input type="date" value={fechaRegistro} max={hoy()} onChange={e => setFechaRegistro(e.target.value)}
              style={{ padding:'8px 12px', border:'1px solid #ddd', borderRadius:8, fontSize:13 }} />
            <select value={kineSelId} onChange={e => setKineSelId(e.target.value)}
              style={{ padding:'8px 12px', border:'1px solid #ddd', borderRadius:8, fontSize:13, flex:1, minWidth:200 }}>
              <option value="">Seleccioná kinesiológo...</option>
              {kines.map(k => <option key={k.id} value={k.id}>{k.apellido} {k.nombre}</option>)}
            </select>
            <button className="btn bd" onClick={intentarRegistrarSinAutorizacion} disabled={registrando || !kineSelId || !fechaRegistro} style={{ minWidth:220 }}>
              {registrando ? 'Registrando...' : '⚠ Registrar sin autorización'}
            </button>
            {exito && <div className="badge br" style={{ padding:'8px 14px', fontSize:13 }}>✓ Sesión registrada sin autorización</div>}
          </div>
        </div>
      )}

      {/* Registro rápido */}
      {!esParticular && !pami && plan && (
        <div className="card" style={{ marginBottom: 14, borderLeft: '3px solid var(--az)' }}>
          <div className="card-title" style={{ marginBottom: 10 }}>Registrar sesión</div>
          <div style={{ fontSize:12, color:'#888', marginBottom:10 }}>
            Por defecto es hoy — elegí una fecha anterior si es una sesión que se pasó por alto cargar.
            {conCopago && (tieneCreditoCopago(pac)
              ? ` Tiene pack de copago activo (${pac.copagoPlan.sesionesTotal - (pac.copagoPlan.sesionesUsadas||0)} restantes) — se descuenta solo.`
              : ' Este paciente requiere copago: al confirmar te va a preguntar si lo pagó.')}
          </div>
          {sesRestantes !== null && sesRestantes <= 0 && (
            <div className="al alr" style={{ marginBottom: 10 }}>
              ⚠ No le quedan sesiones disponibles en el plan actual — si igual asistió, se puede registrar igual. Queda en negativo hasta que se cargue una orden nueva.
            </div>
          )}
          <div className="row" style={{ flexWrap:'wrap', gap:10 }}>
            <input type="date" value={fechaRegistro} max={hoy()} onChange={e => setFechaRegistro(e.target.value)}
              style={{ padding:'8px 12px', border:'1px solid #ddd', borderRadius:8, fontSize:13 }} />
            <select value={kineSelId} onChange={e => setKineSelId(e.target.value)}
              style={{ padding:'8px 12px', border:'1px solid #ddd', borderRadius:8, fontSize:13, flex:1, minWidth:200 }}>
              <option value="">Seleccioná kinesiológo...</option>
              {kines.map(k => <option key={k.id} value={k.id}>{k.apellido} {k.nombre}</option>)}
            </select>
            <button className="btn bp" onClick={intentarRegistrar} disabled={registrando || !kineSelId || !fechaRegistro} style={{ minWidth:160 }}>
              {registrando ? 'Registrando...' : conToken ? '🔑 ✓ Marcar asistencia' : '✓ Marcar asistencia'}
            </button>
            {exito && <div className="badge bg" style={{ padding:'8px 14px', fontSize:13 }}>✓ Sesión registrada{sesRestantes !== null ? ` — quedan ${sesRestantes - 1} sesiones` : ''}</div>}
          </div>
          {sesRestantes !== null && sesRestantes <= 3 && sesRestantes > 0 && (
            <div style={{ fontSize:12, color:'var(--na)', marginTop:8 }}>⚠ Quedan solo {sesRestantes} sesión{sesRestantes>1?'es':''} en el plan</div>
          )}
        </div>
      )}

      {/* Historial */}
      <div className="card">
        <div className="card-title">Historial de sesiones ({turnos.length})</div>
        {turnos.length === 0 ? (
          <div className="emt">Sin turnos registrados</div>
        ) : (
          <div className="tw">
            <table>
              <thead>
                <tr><th>Fecha</th><th>Hora</th><th>Kinesiológo</th><th>Sesión N°</th><th>Asistencia</th></tr>
              </thead>
              <tbody>
                {turnos.map(t => (
                  <FilaTurno key={t.id} turno={t} kines={kines}
                    onAnular={anularTurno}
                    onCambiarKine={cambiarKineTurno}
                    onCambiarHora={cambiarHoraTurno}
                    onMarcarPagada={marcarComoPagada} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
