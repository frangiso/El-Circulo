import { useState, useEffect, useRef } from 'react'
import { collection, query, where, getDocs, orderBy, doc, writeBatch, deleteDoc, serverTimestamp } from 'firebase/firestore'
import { db } from '../../firebase'
import { useNavigate } from 'react-router-dom'
import { useCache } from '../../context/AppCache'
import { estadoPlan, diasHabilesRestantes, hoy, horaActual, necesitaToken, esParticular, esPami, tieneCreditoCopago } from '../../utils/helpers'

const ILupa = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
  </svg>
)

const DIAS = ['Dom','Lun','Mar','Mié','Jue','Vie','Sáb']

function fmtFechaCor(s) {
  const [y,m,d] = s.split('-'); return d+'/'+m
}

function getLunesDeSemana(fechaRef) {
  const d = new Date(fechaRef + 'T00:00:00')
  const dia = d.getDay()
  const diff = dia === 0 ? -6 : 1 - dia
  d.setDate(d.getDate() + diff)
  return d.toISOString().split('T')[0]
}

function getSemana(lunes) {
  const dias = []
  for (let i = 0; i < 7; i++) {
    const d = new Date(lunes + 'T00:00:00')
    d.setDate(d.getDate() + i)
    dias.push(d.toISOString().split('T')[0])
  }
  return dias
}

function ModalToken({ obraSocial, onConfirmar, onCancelar }) {
  return (
    <div className="mo" onClick={e => { if (e.target === e.currentTarget) onCancelar() }}>
      <div className="mc">
        <div style={{ textAlign: 'center', marginBottom: 16 }}>
          <div style={{ fontSize: 36, marginBottom: 8 }}>🔑</div>
          <div className="mt" style={{ marginBottom: 6 }}>Recordatorio de token</div>
          <div style={{ fontSize: 13, color: '#666', lineHeight: 1.6 }}>
            Este paciente tiene <strong>{obraSocial}</strong>.<br />
            Recordá pedirle el <strong>token de autorización</strong> antes de registrar la sesión.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, marginTop: 20 }}>
          <button className="btn bs" style={{ flex: 1 }} onClick={onCancelar}>Cancelar</button>
          <button className="btn bp" style={{ flex: 1 }} onClick={onConfirmar}>✓ Token pedido, confirmar</button>
        </div>
      </div>
    </div>
  )
}

function PlanBadge({ p }) {
  if (!p || !p.plan) return <span className="badge bk">Sin plan</span>
  const e = estadoPlan(p.plan)
  if (e === 'vencido') return <span className="badge br">Venc.</span>
  if (e === 'por-vencer') return <span className="badge ba">{diasHabilesRestantes(p.plan.fechaVencimiento)}d</span>
  return <span className="badge bg">Ok</span>
}

function AsistenciaBtn({ turno, onCambio, onEliminar }) {
  const [loading, setLoading] = useState(false)
  const est = turno.asistencia || 'pendiente'
  async function marcar(v) { if (loading) return; setLoading(true); await onCambio(turno, v); setLoading(false) }
  async function eliminar() { if (loading) return; setLoading(true); await onEliminar(turno); setLoading(false) }
  if (est === 'asistio') return (
    <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
      <span className={turno.autorizado === false ? 'badge br' : 'badge bg'}>{turno.autorizado === false ? 'Sin autorizar' : 'Asistió'}</span>
      {turno.pagadoConPack && <span className="badge bg">Pack</span>}
      {turno.pagado === false && <span className="badge ba">Debe</span>}
      <button className="btn bs bsm" style={{ fontSize: 11, padding: '3px 7px' }} onClick={eliminar} disabled={loading}>✕</button>
    </div>
  )
  if (est === 'falto') return (
    <div className="row" style={{ gap: 4 }}>
      <span className="badge br">Faltó</span>
      <button className="btn bs bsm" style={{ fontSize: 11, padding: '3px 7px' }} onClick={eliminar} disabled={loading}>✕</button>
    </div>
  )
  return (
    <div className="row" style={{ gap: 4 }}>
      <button className="btn bsuc bsm" onClick={() => marcar('asistio')} disabled={loading}>✓ Asistió</button>
      <button className="btn bd bsm" onClick={() => marcar('falto')} disabled={loading}>✗ Faltó</button>
    </div>
  )
}

function KineSelector({ turno, kines, onCambio }) {
  const [editando, setEditando] = useState(false)
  const [loading, setLoading] = useState(false)
  async function cambiar(kineId) {
    if (!kineId || kineId === turno.kinesiologoId) { setEditando(false); return }
    setLoading(true); await onCambio(turno, kineId); setEditando(false); setLoading(false)
  }
  if (editando) return (
    <select autoFocus defaultValue={turno.kinesiologoId}
      onChange={e => cambiar(e.target.value)} onBlur={() => setEditando(false)} disabled={loading}
      style={{ fontSize: 12, padding: '3px 6px', border: '1px solid var(--az)', borderRadius: 6, background: '#fff' }}>
      <option value="">Seleccioná...</option>
      {kines.map(k => <option key={k.id} value={k.id}>{k.apellido} {k.nombre}</option>)}
    </select>
  )
  return (
    <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
      <span style={{ fontSize: 12 }}>{turno.kinesiologoNombre}</span>
      <button className="btn bs bsm" style={{ fontSize: 10, padding: '2px 6px' }} onClick={() => setEditando(true)}>✎</button>
    </div>
  )
}

export default function Turnos() {
  const navigate = useNavigate()
  const { getKines, getPacientes, invalidarPacs } = useCache()
  const [vista, setVista]       = useState('dia')
  const [turnos, setTurnos]     = useState([])
  const [mapaP, setMapaP]       = useState({})
  const [kines, setKines]       = useState([])
  const [kineFiltro, setKF]     = useState('')
  const [fecha, setFecha]       = useState(hoy())
  const [lunes, setLunes]       = useState(getLunesDeSemana(hoy()))
  const [busqNombre, setBN]     = useState('')
  const [buscado, setBuscado]   = useState(false)
  const [cargando, setCargando] = useState(false)
  const [modalToken, setModalToken] = useState(null)
  const timer = useRef(null)

  useEffect(() => {
    Promise.all([getKines(), getPacientes()]).then(([k, pacs]) => {
      setKines(k)
      const m = {}; pacs.forEach(p => { m[p.id] = p }); setMapaP(m)
    })
  }, [])

  async function buscarDia(f) {
    setCargando(true); setBuscado(true)
    const snap = await getDocs(query(collection(db,'turnos'), where('fecha','==',f), orderBy('hora')))
    setTurnos(snap.docs.map(d => ({ id: d.id, ...d.data() })))
    setCargando(false)
  }

  function onFechaChange(f) {
    setFecha(f); clearTimeout(timer.current)
    timer.current = setTimeout(() => buscarDia(f), 400)
  }

  async function buscarSemana(l) {
    setCargando(true); setBuscado(true)
    const semana = getSemana(l)
    const snap = await getDocs(query(
      collection(db,'turnos'),
      where('fecha','>=',semana[0]),
      where('fecha','<=',semana[6]),
      orderBy('fecha'), orderBy('hora')
    ))
    setTurnos(snap.docs.map(d => ({ id: d.id, ...d.data() })))
    setCargando(false)
  }

  function semanaAnterior() {
    const d = new Date(lunes + 'T00:00:00'); d.setDate(d.getDate() - 7)
    const nl = d.toISOString().split('T')[0]; setLunes(nl); buscarSemana(nl)
  }
  function semanaSiguiente() {
    const d = new Date(lunes + 'T00:00:00'); d.setDate(d.getDate() + 7)
    const nl = d.toISOString().split('T')[0]; setLunes(nl); buscarSemana(nl)
  }

  function cambiarVista(v) {
    setVista(v); setTurnos([]); setBuscado(false); setBN('')
    if (v === 'semana') { const nl = getLunesDeSemana(fecha); setLunes(nl); buscarSemana(nl) }
  }

  // Intercepta asistencia si necesita token
  function intentarCambiarAsistencia(turno, nuevoEst) {
    if (nuevoEst === 'asistio' && necesitaToken(turno.obraSocial)) {
      setModalToken({ turno, nuevoEst })
      return
    }
    cambiarAsistencia(turno, nuevoEst)
  }

  function confirmarToken() {
    const { turno, nuevoEst } = modalToken
    setModalToken(null)
    cambiarAsistencia(turno, nuevoEst)
  }

  async function cambiarAsistencia(turno, nuevoEst) {
    try {
      const pac = mapaP[turno.pacienteId]
      const batch = writeBatch(db)
      const turnoData = { asistencia: nuevoEst, asistenciaTs: serverTimestamp() }
      // El turno puede tener una hora de agenda distinta a cuándo se marca la asistencia
      // realmente (ej: turno de las 10hs pero se carga la asistencia a la tarde) — guardamos
      // la hora real en que se marcó para que los reportes de mañana/tarde usen esa, no la agendada
      if (nuevoEst === 'asistio') turnoData.horaAsistencia = horaActual()

      // Particular/PAMI (sin plan de obra social): si tiene crédito de un pack cargado,
      // la sesión se paga sola con eso, igual que si se registrara desde la ficha del
      // paciente — antes esto no se tenía en cuenta acá y la sesión quedaba "flotando",
      // sin descontar el pack ni figurar como deuda
      const sinPlanObraSocial = !pac?.plan
      const usaPack = sinPlanObraSocial && nuevoEst === 'asistio' && tieneCreditoCopago(pac)
      if (sinPlanObraSocial && !usaPack) {
        if (esParticular(pac) || esPami(pac)) turnoData.pagado = nuevoEst === 'asistio' ? false : null
        else turnoData.autorizado = nuevoEst === 'asistio' ? false : null
      }
      if (usaPack) { turnoData.pagado = true; turnoData.pagadoConPack = true }

      batch.update(doc(db,'turnos',turno.id), turnoData)
      if (nuevoEst === 'asistio' && pac?.plan) {
        const n = (pac.plan.sesionesUsadas || 0) + 1
        batch.update(doc(db,'pacientes',turno.pacienteId), { 'plan.sesionesUsadas': n })
        await batch.commit()
        setMapaP(p => ({ ...p, [turno.pacienteId]: { ...pac, plan: { ...pac.plan, sesionesUsadas: n } } }))
        invalidarPacs()
      } else if (nuevoEst === 'pendiente' && turno.asistencia === 'asistio' && pac?.plan) {
        const n = Math.max(0, (pac.plan.sesionesUsadas || 0) - 1)
        batch.update(doc(db,'pacientes',turno.pacienteId), { 'plan.sesionesUsadas': n })
        await batch.commit()
        setMapaP(p => ({ ...p, [turno.pacienteId]: { ...pac, plan: { ...pac.plan, sesionesUsadas: n } } }))
        invalidarPacs()
      } else if (usaPack) {
        const n = (pac.copagoPlan.sesionesUsadas || 0) + 1
        batch.update(doc(db,'pacientes',turno.pacienteId), { 'copagoPlan.sesionesUsadas': n })
        await batch.commit()
        setMapaP(p => ({ ...p, [turno.pacienteId]: { ...pac, copagoPlan: { ...pac.copagoPlan, sesionesUsadas: n } } }))
        invalidarPacs()
      } else if (nuevoEst === 'pendiente' && turno.pagadoConPack && pac?.copagoPlan) {
        const n = Math.max(0, (pac.copagoPlan.sesionesUsadas || 0) - 1)
        batch.update(doc(db,'pacientes',turno.pacienteId), { 'copagoPlan.sesionesUsadas': n })
        await batch.commit()
        setMapaP(p => ({ ...p, [turno.pacienteId]: { ...pac, copagoPlan: { ...pac.copagoPlan, sesionesUsadas: n } } }))
        invalidarPacs()
      } else {
        await batch.commit()
      }
      setTurnos(prev => prev.map(t => t.id === turno.id
        ? { ...t, asistencia: nuevoEst,
            ...(turnoData.horaAsistencia ? { horaAsistencia: turnoData.horaAsistencia } : {}),
            ...('autorizado' in turnoData ? { autorizado: turnoData.autorizado } : {}),
            ...('pagado' in turnoData ? { pagado: turnoData.pagado, pagadoConPack: turnoData.pagadoConPack } : {}) }
        : t
      ))
    } catch(err) { console.error(err); alert('Error al actualizar') }
  }

  async function eliminarTurno(turno) {
    const asistio = turno.asistencia === 'asistio'
    if (!window.confirm(asistio
      ? `¿Eliminar el turno de ${turno.pacienteApellido} ${turno.pacienteNombre}? Ya tiene la asistencia marcada — se borra por completo y no queda registro. Si lo que querés es corregir la hora o el kinesiológo, usá "Editar" en vez de esto.`
      : `¿Eliminar el turno de ${turno.pacienteApellido} ${turno.pacienteNombre}?`
    )) return
    try {
      const pac = mapaP[turno.pacienteId]
      if (turno.asistencia === 'asistio' && pac?.plan) {
        const n = Math.max(0, (pac.plan.sesionesUsadas || 0) - 1)
        const batch = writeBatch(db)
        batch.delete(doc(db,'turnos',turno.id))
        batch.update(doc(db,'pacientes',turno.pacienteId), { 'plan.sesionesUsadas': n })
        await batch.commit()
        setMapaP(p => ({ ...p, [turno.pacienteId]: { ...pac, plan: { ...pac.plan, sesionesUsadas: n } } }))
        invalidarPacs()
      } else if (turno.pagadoConPack && pac?.copagoPlan) {
        const n = Math.max(0, (pac.copagoPlan.sesionesUsadas || 0) - 1)
        const batch = writeBatch(db)
        batch.delete(doc(db,'turnos',turno.id))
        batch.update(doc(db,'pacientes',turno.pacienteId), { 'copagoPlan.sesionesUsadas': n })
        await batch.commit()
        setMapaP(p => ({ ...p, [turno.pacienteId]: { ...pac, copagoPlan: { ...pac.copagoPlan, sesionesUsadas: n } } }))
        invalidarPacs()
      } else {
        await deleteDoc(doc(db,'turnos',turno.id))
      }
      setTurnos(prev => prev.filter(t => t.id !== turno.id))
    } catch(err) { console.error(err); alert('Error al eliminar turno') }
  }

  async function cambiarKine(turno, kineId) {
    try {
      const kine = kines.find(k => k.id === kineId)
      if (!kine) return
      const batch = writeBatch(db)
      batch.update(doc(db,'turnos',turno.id), {
        kinesiologoId: kineId,
        kinesiologoNombre: kine.apellido + ' ' + kine.nombre
      })
      await batch.commit()
      setTurnos(prev => prev.map(t => t.id === turno.id
        ? { ...t, kinesiologoId: kineId, kinesiologoNombre: kine.apellido + ' ' + kine.nombre } : t
      ))
    } catch(err) { console.error(err); alert('Error al cambiar kinesiológo') }
  }

  const filtrados = turnos.filter(t => {
    const nom = (t.pacienteApellido + ' ' + t.pacienteNombre).toLowerCase()
    return nom.includes(busqNombre.toLowerCase()) && (kineFiltro ? t.kinesiologoId === kineFiltro : true)
  })
  const asistieron = turnos.filter(t => t.asistencia === 'asistio').length
  const faltaron   = turnos.filter(t => t.asistencia === 'falto').length
  const pendientes = turnos.filter(t => !t.asistencia || t.asistencia === 'pendiente').length

  const semana = getSemana(lunes)
  const horasSet = [...new Set(turnos.map(t => t.hora))].sort()
  const gridData = {}
  turnos.forEach(t => {
    if (!gridData[t.fecha]) gridData[t.fecha] = {}
    if (!gridData[t.fecha][t.hora]) gridData[t.fecha][t.hora] = []
    gridData[t.fecha][t.hora].push(t)
  })

  function renderSemana() {
    const hoy2 = hoy()
    return (
      <div>
        <div className="row" style={{ marginBottom: 12, justifyContent: 'space-between' }}>
          <button className="btn bs bsm" onClick={semanaAnterior}>← Anterior</button>
          <span style={{ fontSize: 13, fontWeight: 600 }}>{fmtFechaCor(semana[0])} — {fmtFechaCor(semana[6])}</span>
          <button className="btn bs bsm" onClick={semanaSiguiente}>Siguiente →</button>
        </div>
        {cargando ? (
          <div className="sc"><div className="sp" /></div>
        ) : horasSet.length === 0 ? (
          <div className="card"><div className="emt">No hay turnos esta semana</div></div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr>
                  <th style={{ width: 55, padding: '8px 6px', background: '#f8f8f8', border: '1px solid #eee', textAlign: 'center', fontSize: 11 }}>Hora</th>
                  {semana.map((f, i) => (
                    <th key={f} style={{ padding: '8px 6px', border: '1px solid #eee', textAlign: 'center', fontSize: 11, minWidth: 110, background: f === hoy2 ? 'var(--azc)' : '#f8f8f8', color: f === hoy2 ? 'var(--az)' : 'inherit' }}>
                      <div style={{ fontWeight: 700 }}>{DIAS[i]}</div>
                      <div style={{ fontWeight: 400, opacity: .7 }}>{fmtFechaCor(f)}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {horasSet.map(hora => (
                  <tr key={hora}>
                    <td style={{ padding: '6px', border: '1px solid #eee', textAlign: 'center', fontWeight: 700, color: '#666', background: '#fafafa' }}>{hora}</td>
                    {semana.map(f => {
                      const celdaTurnos = (gridData[f]?.[hora] || []).filter(t => kineFiltro ? t.kinesiologoId === kineFiltro : true)
                      return (
                        <td key={f} style={{ padding: '4px 5px', border: '1px solid #eee', verticalAlign: 'top', background: f === hoy2 ? '#fafeff' : 'white' }}>
                          {celdaTurnos.map(t => {
                            const pac = mapaP[t.pacienteId]
                            const estP = pac?.plan ? estadoPlan(pac.plan) : null
                            const bg = t.asistencia === 'asistio' ? '#f0fff4' : t.asistencia === 'falto' ? '#fff5f5' : estP === 'vencido' ? '#fff8f8' : 'white'
                            return (
                              <div key={t.id} style={{ background: bg, borderRadius: 5, padding: '4px 6px', marginBottom: 3, border: '1px solid #e8e8e8' }}>
                                <div style={{ fontWeight: 700, fontSize: 11, color: 'var(--az)', cursor: 'pointer' }} onClick={() => navigate('/pacientes/' + t.pacienteId)}>
                                  {t.pacienteApellido} {t.pacienteNombre}
                                  {necesitaToken(t.obraSocial) && <span title="Pedir token"> 🔑</span>}
                                </div>
                                <div style={{ fontSize: 10, color: '#888', marginTop: 1 }}>
                                  <KineSelector turno={t} kines={kines} onCambio={cambiarKine} />
                                </div>
                                {estP === 'vencido' && <div style={{ fontSize: 10, color: 'var(--ro)' }}>⚠ Vencido</div>}
                                {estP === 'por-vencer' && <div style={{ fontSize: 10, color: 'var(--na)' }}>⚠ {diasHabilesRestantes(pac.plan.fechaVencimiento)}d</div>}
                                {t.autorizado === false && <div style={{ fontSize: 10, color: 'var(--ro)' }}>⚠ Sin autorizar</div>}
                                <div style={{ marginTop: 3 }}>
                                  <AsistenciaBtn turno={t} onCambio={intentarCambiarAsistencia} onEliminar={eliminarTurno} />
                                </div>
                              </div>
                            )
                          })}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    )
  }

  function renderDia() {
    return (
      <div>
        <div className="filtros">
          <div className="sw" style={{ flex: 1, minWidth: 180 }}>
            <ILupa />
            <input className="si" placeholder="Filtrar por nombre..." value={busqNombre} onChange={e => setBN(e.target.value)} />
          </div>
          <input type="date" value={fecha} onChange={e => onFechaChange(e.target.value)} />
          <select value={kineFiltro} onChange={e => setKF(e.target.value)}>
            <option value="">Todos los kinesiológos</option>
            {kines.map(k => <option key={k.id} value={k.id}>{k.apellido} {k.nombre}</option>)}
          </select>
          <button className="btn bp bsm" onClick={() => buscarDia(fecha)}>Buscar</button>
        </div>
        {buscado && turnos.length > 0 && (
          <div className="mets" style={{ gridTemplateColumns: 'repeat(3,1fr)', marginBottom: 14 }}>
            <div className="met"><div className="met-l">Asistieron</div><div className="met-v cve">{asistieron}</div></div>
            <div className="met"><div className="met-l">Faltaron</div><div className="met-v cro">{faltaron}</div></div>
            <div className="met"><div className="met-l">Sin confirmar</div><div className="met-v cgr">{pendientes}</div></div>
          </div>
        )}
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          {cargando ? (
            <div className="sc"><div className="sp" /></div>
          ) : !buscado ? (
            <div className="empty-search">
              <ILupa />
              <p>Elegí una fecha para ver los turnos</p>
              <span>o hacé clic en "Buscar" para cargar el día de hoy</span>
            </div>
          ) : filtrados.length === 0 ? (
            <div className="emt">No hay turnos para esta fecha</div>
          ) : (
            <div className="tw">
              <table>
                <thead>
                  <tr>
                    <th>Hora</th><th>Paciente</th><th>Obra social</th>
                    <th>Kinesiológo</th><th>Sesión</th><th>Plan</th>
                    <th>Asistencia</th><th></th>
                  </tr>
                </thead>
                <tbody>
                  {filtrados.map(t => {
                    const pac = mapaP[t.pacienteId]
                    const estP = pac?.plan ? estadoPlan(pac.plan) : null
                    return (
                      <tr key={t.id} style={{ background: t.autorizado === false ? '#fff5f5' : estP === 'vencido' ? '#fff8f8' : estP === 'por-vencer' ? '#fffbf0' : 'inherit' }}>
                        <td className="fw6">{t.hora}</td>
                        <td>
                          <div style={{ cursor: 'pointer', color: 'var(--az)' }} onClick={() => navigate('/pacientes/' + t.pacienteId)}>
                            {t.pacienteApellido} {t.pacienteNombre}
                            {necesitaToken(t.obraSocial) && <span title="Pedir token"> 🔑</span>}
                          </div>
                          {estP === 'vencido' && <div style={{ fontSize: 11, color: 'var(--ro)', marginTop: 2 }}>⚠ Plan vencido</div>}
                          {estP === 'por-vencer' && <div style={{ fontSize: 11, color: 'var(--na)', marginTop: 2 }}>⚠ Vence en {diasHabilesRestantes(pac.plan.fechaVencimiento)}d</div>}
                        </td>
                        <td>{t.obraSocial ? <span className="badge bb">{t.obraSocial}</span> : '—'}</td>
                        <td><KineSelector turno={t} kines={kines} onCambio={cambiarKine} /></td>
                        <td>
                          {t.autorizado === false
                            ? <span className="badge br" style={{ fontSize: 10 }}>Sin autorizar</span>
                            : (t.nroSesion ? t.nroSesion + '/' + (pac?.plan?.sesionesTotal || '?') : '—')
                          }
                        </td>
                        <td><PlanBadge p={pac} /></td>
                        <td><AsistenciaBtn turno={t} onCambio={intentarCambiarAsistencia} onEliminar={eliminarTurno} /></td>
                        <td>
                          <button className="btn bs bsm" style={{ fontSize: 11 }} onClick={() => navigate('/turnos/' + t.id + '/editar')}>Editar</button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div>
      {modalToken && (
        <ModalToken
          obraSocial={modalToken.turno.obraSocial}
          onConfirmar={confirmarToken}
          onCancelar={() => setModalToken(null)}
        />
      )}
      <div className="ph">
        <div className="ptitle">Turnos</div>
        <button className="btn bp" onClick={() => navigate('/turnos/nuevo')}>+ Nuevo turno</button>
      </div>
      <div className="row" style={{ marginBottom: 14, justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', border: '1px solid #ddd', borderRadius: 8, overflow: 'hidden' }}>
          <button onClick={() => cambiarVista('dia')} style={{ padding: '7px 18px', fontSize: 13, fontWeight: 600, cursor: 'pointer', border: 'none', background: vista === 'dia' ? 'var(--az)' : '#fff', color: vista === 'dia' ? '#fff' : '#666' }}>
            Vista día
          </button>
          <button onClick={() => cambiarVista('semana')} style={{ padding: '7px 18px', fontSize: 13, fontWeight: 600, cursor: 'pointer', border: 'none', borderLeft: '1px solid #ddd', background: vista === 'semana' ? 'var(--az)' : '#fff', color: vista === 'semana' ? '#fff' : '#666' }}>
            Vista semana
          </button>
        </div>
        {vista === 'semana' && (
          <select value={kineFiltro} onChange={e => setKF(e.target.value)} style={{ padding: '7px 11px', border: '1px solid #ddd', borderRadius: 8, fontSize: 13 }}>
            <option value="">Todos los kinesiológos</option>
            {kines.map(k => <option key={k.id} value={k.id}>{k.apellido} {k.nombre}</option>)}
          </select>
        )}
      </div>
      {vista === 'dia' ? renderDia() : renderSemana()}
    </div>
  )
}
