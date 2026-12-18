import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import { audit } from './audit.js';
import { buildBusinessKey } from './businessKey.js';
import { utcRangeForLocalDates } from './dates.js';
import type { Queryable } from './db/types.js';
import { AppError } from './errors.js';
import { generateExport } from './excel.js';
import { log } from './logger.js';
import { getActiveMailConfig, insertAuthorization } from './orchestrator.js';
import type { OrchestratorDeps } from './orchestrator.js';
import type { ParsedAuthorization } from './parser.js';
import { VOLUME_UNIT } from './parser.js';
import { getRunDto } from './queries.js';
import { normalizeDocument, normalizePlace, parseTerpelRoute } from './recon/normalize.js';
import type { ExcelImportResultDto, Outcome } from './types.js';

/**
 * Importación del «estado de cuenta» Excel de Terpel como sustituto del correo de autorización.
 * Cada fila se trata como un mensaje: misma clave de negocio, mismo servicio/versiones y mismas reglas de revisión.
 * Diferencias deliberadas frente al correo:
 *  - una fila idéntica (en los campos confiables) a la versión vigente NO crea versión: se marca «duplicado»;
 *  - la ruta viene compacta y recortada por SAP («SANTAMARTA VILLADELROSARI»): se resuelve contra lugares conocidos
 *    solo si la coincidencia es única; si no, queda sin ruta (la conciliación la deja en «datos insuficientes»);
 *  - en una nueva versión se conservan de la anterior los campos que el Excel no trae bien (ruta, nombre del conductor…).
 */
export const EXCEL_PARSER_VERSION = 'xlsx-1.0.0';
export const EXCEL_MAILBOX = 'excel-upload';
export const MAX_EXCEL_BYTES = 3_000_000;
const EXPECTED_AGENT = '611037';

const COLS = {
  transport: 'numero de transporte',
  startDate: 'inicio pl transp',
  agent: 'agente servicios',
  expense: 'numero gastos transporte',
  plant: 'puesto de expediccion mercancia',
  status: 'stat global transp',
  reference: 'denom p referencia',
  purchase: 'documento compras',
  quantity: 'cantidad condicion',
  unit: 'um de la condicion',
  net: 'valor neto',
  currency: 'moneda',
  plate: 'n vehiculo',
  driverId: 'identificacion',
  driverFirst: 'nombre conductor',
  driverLast: 'apellidos',
  billing: 'fac ent empresa',
  entrySheet: 'hoja de entrada',
} as const;
type ColKey = keyof typeof COLS;
const REQUIRED: ColKey[] = ['transport', 'startDate', 'expense', 'reference', 'purchase', 'quantity', 'unit', 'net', 'currency', 'plate', 'driverId', 'entrySheet'];

const normHeader = (v: unknown): string =>
  String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[º°]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

export interface ExcelRow {
  rowNumber: number;
  values: Partial<Record<ColKey, string>>;
  raw: Record<string, string>;
}

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, '0')}-${String(v.getUTCDate()).padStart(2, '0')}`;
  if (typeof v === 'object') {
    if ('result' in v) return cellText((v as { result: ExcelJS.CellValue }).result);
    if ('richText' in v) return (v as { richText: { text: string }[] }).richText.map((t) => t.text).join('');
    if ('text' in v) return String((v as { text: unknown }).text);
    return '';
  }
  return String(v).trim();
}

/** Lee la primera hoja; las columnas se ubican por el NOMBRE del encabezado (sin tildes ni puntuación). */
export async function readEstadoCuenta(data: Buffer): Promise<ExcelRow[]> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(data as unknown as ArrayBuffer);
  } catch {
    throw new AppError(400, 'INVALID_EXCEL', 'El archivo no es un Excel (.xlsx) válido');
  }
  const ws = wb.worksheets[0];
  if (!ws) throw new AppError(400, 'INVALID_EXCEL', 'El Excel no tiene hojas');
  const header = ws.getRow(1);
  const colIndex = new Map<ColKey, number>();
  const headerNames = new Map<number, string>();
  header.eachCell((cell, col) => {
    const name = cellText(cell.value);
    headerNames.set(col, name);
    const n = normHeader(name);
    for (const [k, label] of Object.entries(COLS) as [ColKey, string][]) if (n === label && !colIndex.has(k)) colIndex.set(k, col);
  });
  const missing = REQUIRED.filter((k) => !colIndex.has(k));
  if (missing.length > 0) {
    throw new AppError(400, 'EXCEL_MISSING_COLUMNS', `Faltan columnas en el Excel: ${missing.map((k) => COLS[k]).join(', ')}`);
  }
  const rows: ExcelRow[] = [];
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const values: Partial<Record<ColKey, string>> = {};
    for (const [k, col] of colIndex) values[k] = cellText(row.getCell(col).value);
    if (Object.values(values).every((v) => !v)) return;
    const raw: Record<string, string> = {};
    for (const [col, name] of headerNames) raw[name] = cellText(row.getCell(col).value);
    rows.push({ rowNumber: n, values, raw });
  });
  return rows;
}

/** «2026-11-21», «21.11.2026» o «21/11/2026» → AAAA-MM-DD. */
function toIsoDate(s: string): string | null {
  let iso: string | null = null;
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) iso = `${m[1]}-${m[2]}-${m[3]}`;
  else {
    m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(s);
    if (m) iso = `${m[3]}-${(m[2] as string).padStart(2, '0')}-${(m[1] as string).padStart(2, '0')}`;
  }
  // Solo fechas reales del calendario (un 12/15/2026 en formato EE. UU. no se acepta).
  if (!iso) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
}

/** Número del Excel: llega como número nativo ("10213", "2432015.5"); también admite "1.234,56". */
function toDecimal(s: string): string | null {
  const t = s.replace(/[$\s]/g, '');
  if (t === '') return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return String(Number(t));
  if (/^-?\d{1,3}(\.\d{3})*(,\d+)?$/.test(t)) return String(Number(t.replace(/\./g, '').replace(',', '.')));
  return null;
}

const compact = (s: string): string => s.replace(/ /g, '');

/** Vocabulario de lugares conocidos (nombre normalizado). */
export async function loadKnownPlaces(q: Queryable): Promise<string[]> {
  const set = new Set<string>();
  const silog = await q.query<{ p: string | null }>(
    `select distinct origin_city as p from silogtran_records union select distinct destination_city from silogtran_records`,
  );
  for (const r of silog.rows) { const n = normalizePlace(r.p); if (n) set.add(n); }
  const al = await q.query<{ terpel_norm: string; silog_norm: string }>('select terpel_norm, silog_norm from place_aliases');
  for (const r of al.rows) { if (r.terpel_norm) set.add(r.terpel_norm); if (r.silog_norm) set.add(r.silog_norm); }
  const routes = await q.query<{ route: string }>('select distinct route from authorizations where route is not null');
  for (const r of routes.rows) {
    const p = parseTerpelRoute(r.route);
    if (p) { set.add(p.origin); set.add(p.destination); }
  }
  return [...set];
}

/** Un lugar compacto (posiblemente recortado) → nombre conocido, solo si es único. */
function resolvePlace(token: string, places: string[]): string | null {
  const t = compact(normalizePlace(token) ?? '');
  if (t.length < 4) return null;
  const exact = [...new Set(places.filter((p) => compact(p) === t))];
  if (exact.length === 1) return exact[0] as string;
  if (exact.length > 1) return null;
  const pref = [...new Set(places.filter((p) => compact(p).startsWith(t)))];
  return pref.length === 1 ? (pref[0] as string) : null;
}

/** «6008541324SANTAMARTA VILLADELROSARI» → «SANTA MARTA - VILLA DEL ROSARIO» (o null si no es inequívoco). */
export function resolveExcelRoute(reference: string, transport: string, places: string[]): { route: string | null; detail: string | null } {
  let rest = reference.trim();
  if (!rest.startsWith(transport)) return { route: null, detail: `la referencia «${reference}» no empieza por el número de transporte` };
  rest = rest.slice(transport.length).trim();
  const parts = rest.split(/\s+/).filter(Boolean);
  if (parts.length !== 2) return { route: null, detail: `no se pudo separar origen y destino de «${rest}»` };
  const origin = resolvePlace(parts[0] as string, places);
  const destination = resolvePlace(parts[1] as string, places);
  if (!origin || !destination) {
    return { route: null, detail: `no se reconoció ${!origin ? `el origen «${parts[0]}»` : ''}${!origin && !destination ? ' ni ' : ''}${!destination ? `el destino «${parts[1]}»` : ''}` };
  }
  return { route: `${origin} - ${destination}`, detail: null };
}

interface RowIssue { code: string; severity: 'info' | 'warning' | 'error'; field: string | null; detail: string }

export function rowToParsed(row: ExcelRow, places: string[]): { parsed: ParsedAuthorization; issues: RowIssue[]; gallons: boolean } {
  const v = row.values;
  const issues: RowIssue[] = [];
  const s = (k: ColKey): string | null => { const x = (v[k] ?? '').trim(); return x === '' ? null : x; };
  const transport = s('transport');
  const expense = s('expense');
  const driver = s('driverId');
  const unitRaw = s('unit');
  const gallons = (unitRaw ?? '').toUpperCase() === 'UGL';
  const plate = s('plate');
  const parsed: ParsedAuthorization = {
    parserVersion: EXCEL_PARSER_VERSION,
    templateVariant: 'excel',
    parseStatus: 'ok',
    blockFound: true,
    transportNumber: transport,
    remissionNumber: null,
    expenseNumber: expense && /^\d+$/.test(expense) ? expense.padStart(10, '0') : expense,
    serviceDate: null,
    serviceDateRaw: s('startDate'),
    loadingPlant: null,
    purchaseDoc: s('purchase'),
    serviceEntrySheet: s('entrySheet'),
    netValue: toDecimal(v.net ?? ''),
    netValueRaw: s('net'),
    currency: s('currency')?.toUpperCase() ?? null,
    plate,
    plateNormalized: plate ? plate.toUpperCase().replace(/[^A-Z0-9]/g, '') : null,
    route: null,
    transportVolume: gallons ? toDecimal(v.quantity ?? '') : null,
    transportVolumeRaw: s('quantity') ? `${s('quantity')} ${unitRaw ?? ''}`.trim() : null,
    transportVolumeUnit: gallons ? VOLUME_UNIT : null,
    unitStatus: gallons ? 'confirmed' : 'not_applicable',
    rate: null,
    rateRaw: null,
    driverCode: driver && /^\d+$/.test(driver) ? driver.padStart(10, '0') : driver,
    driverName: [s('driverFirst'), s('driverLast')].filter(Boolean).join(' ') || null,
    rawFields: { ...row.raw, _source: 'excel' },
    issues: [],
  };
  if (!transport) {
    parsed.parseStatus = 'error';
    issues.push({ code: 'MISSING_FIELD', severity: 'error', field: 'transport_number', detail: `Fila ${row.rowNumber}: sin número de transporte` });
    return { parsed, issues, gallons };
  }
  parsed.serviceDate = parsed.serviceDateRaw ? toIsoDate(parsed.serviceDateRaw) : null;
  if (!parsed.serviceDate) issues.push({ code: 'INVALID_DATE', severity: 'error', field: 'service_date', detail: 'Fecha «Inicio pl.transp.» vacía o no válida' });
  if (parsed.netValue === null) issues.push({ code: 'INVALID_DECIMAL', severity: 'error', field: 'net_value_currency', detail: 'Valor neto vacío o no válido' });
  if (!parsed.serviceEntrySheet) issues.push({ code: 'EMPTY_REQUIRED_FIELD', severity: 'error', field: 'service_entry_sheet', detail: 'Sin hoja de entrada' });
  if (!gallons) {
    issues.push({ code: 'UNIT_NOT_GALLONS', severity: 'warning', field: 'transport_volume', detail: `La cantidad viene en ${unitRaw ?? '(sin unidad)'}, no en galones: no se toma como volumen` });
  }
  const route = resolveExcelRoute(v.reference ?? '', transport, places);
  parsed.route = route.route;
  if (!route.route) issues.push({ code: 'ROUTE_UNRESOLVED', severity: 'warning', field: 'route', detail: `Ruta sin resolver: ${route.detail}` });
  const status = s('status');
  if (status && status !== '6') issues.push({ code: 'TRANSPORT_STATUS', severity: 'warning', field: null, detail: `Estado global del transporte ${status} (se esperaba 6, confirmado)` });
  const agent = s('agent');
  if (agent && agent !== EXPECTED_AGENT) issues.push({ code: 'AGENT_MISMATCH', severity: 'warning', field: null, detail: `Agente de servicios ${agent} (se esperaba ${EXPECTED_AGENT})` });
  if (issues.some((i) => i.severity === 'error')) parsed.parseStatus = 'incomplete';
  return { parsed, issues, gallons };
}

/** Campos confiables del Excel con los que se decide si la fila ya está importada. */
interface PrevAuth {
  id: string; expense_number: string | null; service_date: string | null; purchase_doc: string | null; service_entry_sheet: string | null;
  net_value: string | null; currency: string | null; plate_normalized: string | null; transport_volume: string | null; driver_code: string | null;
  route: string | null; driver_name: string | null; loading_plant: string | null; remission_number: string | null; rate: string | null; rate_raw: string | null;
}

const numEq = (a: string | null, b: string | null, tol = 0): boolean =>
  a === null || b === null ? a === b : Math.abs(Number(a) - Number(b)) <= tol;
const txtEq = (a: string | null, b: string | null): boolean => (a ?? '').trim().toUpperCase() === (b ?? '').trim().toUpperCase();

export function diffWithPrevious(p: ParsedAuthorization, prev: PrevAuth, gallons: boolean): string[] {
  const d: string[] = [];
  if (!txtEq(normalizeDocument(p.expenseNumber), normalizeDocument(prev.expense_number))) d.push('expense_number');
  if (p.serviceDate !== prev.service_date) d.push('service_date');
  if (!txtEq(p.purchaseDoc, prev.purchase_doc)) d.push('purchase_doc');
  if (!txtEq(p.serviceEntrySheet, prev.service_entry_sheet)) d.push('service_entry_sheet');
  if (!numEq(p.netValue, prev.net_value)) d.push('net_value');
  if (!txtEq(p.currency, prev.currency)) d.push('currency');
  if (!txtEq(p.plateNormalized, prev.plate_normalized)) d.push('plate_normalized');
  if (!txtEq(normalizeDocument(p.driverCode), normalizeDocument(prev.driver_code))) d.push('driver_code');
  // El Excel redondea el volumen a galones enteros (10213 frente a 10212,97 del correo).
  if (gallons && !numEq(p.transportVolume, prev.transport_volume, 0.5)) d.push('transport_volume');
  if (p.route) {
    const a = parseTerpelRoute(p.route); const b = parseTerpelRoute(prev.route);
    if (b && a && (a.origin !== b.origin || a.destination !== b.destination)) d.push('route');
  }
  return d;
}

export async function importEstadoCuenta(
  deps: Pick<OrchestratorDeps, 'db' | 'storage'>,
  input: { actor: string; fileName: string; data: Buffer },
): Promise<ExcelImportResultDto> {
  if (input.data.length === 0) throw new AppError(400, 'EMPTY_FILE', 'El archivo está vacío');
  if (input.data.length > MAX_EXCEL_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', 'El archivo supera el tamaño máximo (3 MB)');
  const rows = await readEstadoCuenta(input.data);
  if (rows.length === 0) throw new AppError(400, 'EMPTY_EXCEL', 'El Excel no tiene filas de datos');
  const cfg = await getActiveMailConfig(deps.db);
  const places = await loadKnownPlaces(deps.db);
  const prepared = rows.map((r) => ({ row: r, ...rowToParsed(r, places) }));
  const dates = prepared.map((p) => p.parsed.serviceDate).filter((d): d is string => !!d).sort();
  const today = new Date().toISOString().slice(0, 10);
  const from = dates[0] ?? today;
  const to = dates[dates.length - 1] ?? today;
  const range = utcRangeForLocalDates(from, to, Number.POSITIVE_INFINITY); // un estado de cuenta puede abarcar más de un año
  const fileSha = createHash('sha256').update(input.data).digest('hex');
  const fileName = input.fileName.replace(/[^\w .()-]+/g, '_').slice(0, 120) || 'estado-de-cuenta.xlsx';

  let failed = 0;
  const runId = await deps.db.transaction(async (tx) => {
    const run = await tx.query<{ id: string }>(
      `insert into import_runs (mail_config_id, requested_by, date_from_local, date_to_local, utc_start, utc_end_exclusive,
                                status, source, file_name, started_at, finished_at, pages_processed)
       values ($1,$2,$3,$4,$5,$6,'completed','excel',$7, now(), now(), 1) returning id`,
      [cfg.id, input.actor, from, to, range.utcStart.toISOString(), range.utcEndExclusive.toISOString(), fileName],
    );
    const id = run.rows[0]?.id as string;
    // Cada fila en su propio punto de guardado: una fila que la base rechaza no tumba toda la carga; queda registrada.
    for (const p of prepared) {
      await tx.query('savepoint excel_row');
      try {
        await processRow(tx, id, cfg.business_key_strategy, fileName, p);
        await tx.query('release savepoint excel_row');
      } catch (e) {
        await tx.query('rollback to savepoint excel_row');
        const err = e as { code?: string; constraint?: string; column?: string };
        const tech = [err.code, err.constraint, err.column].filter(Boolean).join(' / ') || (e instanceof Error ? e.name : 'error');
        log('excel_import.row_failed', { runId: id, row: p.row.rowNumber, state: err.code ?? null, constraint: err.constraint ?? null, column: err.column ?? null });
        await tx.query(`insert into import_issues (run_id, message_id, authorization_id, code, severity, field, detail) values ($1,null,null,'ROW_FAILED','error',null,$2)`,
          [id, `Fila ${p.row.rowNumber} (transporte ${p.parsed.transportNumber ?? '?'}) no se pudo importar (${tech}); el resto del archivo sí se importó`]);
        failed += 1;
      }
    }
    await tx.query(
      `update import_runs set
          found = (select count(*) from run_messages where run_id = $1),
          imported = (select count(*) from run_messages where run_id = $1 and outcome = 'imported'),
          duplicates = (select count(*) from run_messages where run_id = $1 and outcome = 'duplicate'),
          needs_review = (select count(*) from run_messages where run_id = $1 and outcome in ('needs_review','parse_error'))
                       + (select count(*) from import_issues where run_id = $1 and code = 'ROW_FAILED'),
          ignored = 0
        where id = $1`,
      [id],
    );
    await audit(tx, input.actor, 'run.excel_import', 'import_run', id, { file: fileName, sha256: fileSha, rows: rows.length });
    return id;
  });
  try {
    await deps.storage.put(`uploads/${runId}/${fileSha.slice(0, 12)}-${fileName}`, input.data, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  } catch (e) {
    log('excel_import.store_failed', { runId, error: e instanceof Error ? e.message : String(e) });
  }
  await generateExport(deps, runId, input.actor);
  const run = await getRunDto(deps.db, runId);
  const outcomes = await deps.db.query<{ outcome: Outcome; n: string }>(`select outcome, count(*)::text as n from run_messages where run_id = $1 group by outcome`, [runId]);
  const by = (o: Outcome): number => Number(outcomes.rows.find((r) => r.outcome === o)?.n ?? 0);
  log('excel_import.done', { runId, rows: rows.length });
  return { run, rows: rows.length, imported: by('imported'), duplicates: by('duplicate'), needsReview: by('needs_review'), errors: by('parse_error') + failed };
}

async function processRow(
  tx: Queryable,
  runId: string,
  strategy: Parameters<typeof buildBusinessKey>[0],
  fileName: string,
  p: { row: ExcelRow; parsed: ParsedAuthorization; issues: RowIssue[]; gallons: boolean },
): Promise<void> {
  const { row, parsed } = p;
  const issues = [...p.issues];
  // Identidad por CONTENIDO: el estado de cuenta es acumulado; volver a subirlo no debe crear nada.
  const content = [
    parsed.transportNumber, parsed.serviceDate, parsed.expenseNumber, parsed.purchaseDoc, parsed.serviceEntrySheet, parsed.netValue,
    row.values.quantity, row.values.unit, parsed.plateNormalized, normalizeDocument(parsed.driverCode), row.values.reference,
  ].map((x) => x ?? '').join('|');
  const sha = createHash('sha256').update(content).digest('hex');
  const ins = await tx.query<{ id: string }>(
    `insert into source_messages (mailbox, graph_immutable_id, internet_message_id, from_address, subject, received_at, body_content_type, body_sha256, first_run_id)
     values ($1,$2,$2,$3,$4, now(), 'excel-row', $5, $6) on conflict do nothing returning id`,
    [EXCEL_MAILBOX, `xlsx:${sha}`, 'Estado de cuenta (Excel)', `${fileName} · fila ${row.rowNumber} · ${parsed.transportNumber ?? '(sin transporte)'}`, sha, runId],
  );
  let messageId = ins.rows[0]?.id;
  if (!messageId) {
    messageId = (await tx.query<{ id: string }>(`select id from source_messages where mailbox = $1 and graph_immutable_id = $2`, [EXCEL_MAILBOX, `xlsx:${sha}`])).rows[0]?.id as string;
    await tx.query(`insert into run_messages (run_id, message_id, outcome) values ($1,$2,'duplicate') on conflict do nothing`, [runId, messageId]);
    return;
  }
  await tx.query(`insert into source_message_bodies (message_id, body_raw) values ($1,$2)`, [messageId, JSON.stringify(row.raw)]);
  const setOutcome = (o: Outcome): Promise<unknown> => tx.query(`insert into run_messages (run_id, message_id, outcome) values ($1,$2,$3)`, [runId, messageId, o]);
  const addIssues = async (list: RowIssue[], authId: string | null): Promise<void> => {
    for (const i of list) {
      await tx.query(`insert into import_issues (run_id, message_id, authorization_id, code, severity, field, detail) values ($1,$2,$3,$4,$5,$6,$7)`,
        [runId, messageId, authId, i.code, i.severity, i.field, i.detail]);
    }
  };
  issues.push({ code: 'SOURCE_EXCEL', severity: 'info', field: null, detail: `Tomado del estado de cuenta Excel «${fileName}», fila ${row.rowNumber} (no es un correo de Terpel)` });

  const key = parsed.parseStatus === 'error' ? null : buildBusinessKey(strategy, parsed);
  if (key === null) {
    if (parsed.parseStatus !== 'error') issues.push({ code: 'MISSING_BUSINESS_KEY', severity: 'error', field: null, detail: 'No se pudo construir la clave de negocio' });
    const authId = await insertAuthorization(tx, messageId, null, null, parsed, parsed.parseStatus === 'ok' ? 'error' : parsed.parseStatus);
    await addIssues(issues, authId);
    await setOutcome('parse_error');
    return;
  }

  const existing = await tx.query<{ id: string; current_authorization_id: string | null }>(
    `select id, current_authorization_id from services where business_key = $1 for update`, [key],
  );
  const svc = existing.rows[0];
  if (svc?.current_authorization_id) {
    const prev = (await tx.query<PrevAuth>(
      `select id, expense_number, to_char(service_date,'YYYY-MM-DD') as service_date, purchase_doc, service_entry_sheet, net_value::text as net_value, currency,
              plate_normalized, transport_volume::text as transport_volume, driver_code, route, driver_name, loading_plant, remission_number, rate::text as rate, rate_raw
         from authorizations where id = $1`, [svc.current_authorization_id],
    )).rows[0] as PrevAuth;
    const diff = diffWithPrevious(parsed, prev, p.gallons);
    if (diff.length === 0) {
      // Ya conocido (por correo o por otro Excel) y sin cambios: no se crea versión.
      await addIssues([{ code: 'ALREADY_IMPORTED', severity: 'info', field: null, detail: `El transporte ${parsed.transportNumber} ya estaba importado con los mismos datos` }], null);
      await setOutcome('duplicate');
      return;
    }
    // Lo que el Excel no trae (o trae peor) se conserva de la versión anterior.
    if (!parsed.route) parsed.route = prev.route;
    parsed.driverName = prev.driver_name ?? parsed.driverName;
    parsed.loadingPlant = prev.loading_plant;
    parsed.remissionNumber = prev.remission_number;
    parsed.rate = prev.rate;
    parsed.rateRaw = prev.rate_raw;
    if (!p.gallons) {
      parsed.transportVolume = prev.transport_volume;
      parsed.transportVolumeUnit = prev.transport_volume !== null ? VOLUME_UNIT : null;
      parsed.unitStatus = prev.transport_volume !== null ? 'confirmed' : 'not_applicable';
    }
    const kept = issues.filter((i) => !(i.code === 'ROUTE_UNRESOLVED' && parsed.route) && !(i.code === 'UNIT_NOT_GALLONS' && parsed.transportVolume !== null));
    const v = (await tx.query<{ version_count: number }>(
      `update services set version_count = version_count + 1, updated_at = now() where id = $1 returning version_count`, [svc.id],
    )).rows[0]?.version_count as number;
    const authId = await insertAuthorization(tx, messageId, svc.id, v, parsed, parsed.parseStatus);
    await tx.query(`update services set current_authorization_id = $2 where id = $1`, [svc.id, authId]);
    kept.push({ code: 'CORRECTED_AUTHORIZATION', severity: 'warning', field: null, detail: `Nueva versión ${v} desde el Excel con valores distintos en: ${diff.join(', ')}. Revisar cuál es la vigente.` });
    await addIssues(kept, authId);
    await setOutcome('needs_review');
    return;
  }

  const serviceId = svc?.id ?? ((await tx.query<{ id: string }>(
    `insert into services (business_key, transport_number) values ($1,$2) on conflict (business_key) do update set updated_at = now() returning id`,
    [key, parsed.transportNumber],
  )).rows[0]?.id as string);
  const v = (await tx.query<{ version_count: number }>(
    `update services set version_count = version_count + 1, updated_at = now() where id = $1 returning version_count`, [serviceId],
  )).rows[0]?.version_count as number;
  const authId = await insertAuthorization(tx, messageId, serviceId, v, parsed, parsed.parseStatus);
  await tx.query(`update services set current_authorization_id = $2 where id = $1`, [serviceId, authId]);
  await addIssues(issues, authId);
  await setOutcome(issues.some((i) => i.severity !== 'info') ? 'needs_review' : 'imported');
}
