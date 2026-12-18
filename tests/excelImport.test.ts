import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { diffWithPrevious, importEstadoCuenta, readEstadoCuenta, resolveExcelRoute, rowToParsed } from '../core/excelImport.js';
import { AppError } from '../core/errors.js';
import type { Db } from '../core/db/types.js';
import { MemoryStorage, count, newDb } from './helpers.js';

const HEADERS = [
  'Número De Transporte', 'Inicio pl.transp.', 'Agente servicios', 'Nombre Agente de Servicios', 'Número gastos transporte',
  'Pto.expedic./Pto.recepción', 'Puesto de Expediccion Mercancia', 'Puesto Planificación.', 'Puesto de planificación de transporte',
  'Stat.global transp.', 'Status de transporte', 'Cl.transp.en masa', 'TD: Clase transporte', 'Denom.p.referencia', 'Documento compras',
  'Fecha Contabilización.', 'Cantidad Condición.', 'UM de la condición', 'Valor neto', 'Moneda', 'Nº vehículo', 'Identificación.',
  'Nombre Conductor.', 'Apellidos', 'Fac-Ent / Empresa.', 'Hoja de entrada',
];

interface R { t: string; date: Date; exp: string; ref: string; qty: number; um?: string; net: number; plate: string; drv: string; hoja: string; stat?: string }
const base: R[] = [
  { t: '6008541324', date: new Date(Date.UTC(2026, 9, 11)), exp: '4246408', ref: '6008541324SANTAMARTA VILLADELROSARI', qty: 10400, net: 6385600, plate: 'NUU613', drv: '1098703588', hoja: '1005590352' },
  { t: '6008601127', date: new Date(Date.UTC(2026, 10, 14)), exp: '4225401', ref: '6008601127SANTAMARTA BARRANCABERMEJ', qty: 10310, net: 4412787, plate: 'GQW429', drv: '91452469', hoja: '1005570789' },
  { t: '6008611953', date: new Date(Date.UTC(2026, 10, 21)), exp: '4243123', ref: '6008611953SANTAMARTA BARRANCABERMEJ', qty: 39, um: 'M3', net: 16655, plate: 'TTX163', drv: '1104069545', hoja: '1005585371' },
  { t: '6008618966', date: new Date(Date.UTC(2026, 10, 25)), exp: '4257527', ref: '6008618966SANTAMARTA LAPINTADA', qty: 10489, net: 6901762, plate: 'WHO629', drv: '85450488', hoja: '1005600497' },
];

async function book(rows: R[], headers = HEADERS): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  ws.addRow(headers);
  for (const r of rows) {
    ws.addRow([r.t, r.date, '611037', 'ELOGIA', r.exp, '1P51', 'PLANTA', '1P51', 'PPT', r.stat ?? '6', 'Confirmado', 'ZACC', 'CAMION', r.ref, '4700001649',
      r.date, r.qty, r.um ?? 'UGL', r.net, 'COP', r.plate, r.drv, 'NOMBRE', 'APELLIDO', '180189556', r.hoja]);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const PLACES = ['SANTA MARTA', 'VILLA DEL ROSARIO', 'BARRANCABERMEJA', 'BARRANQUILLA', 'CARTAGENA'];

describe('ruta compacta del estado de cuenta', () => {
  it('resuelve origen y destino recortados solo si la coincidencia es única', () => {
    expect(resolveExcelRoute('6008541324SANTAMARTA VILLADELROSARI', '6008541324', PLACES).route).toBe('SANTA MARTA - VILLA DEL ROSARIO');
    expect(resolveExcelRoute('6008601127SANTAMARTA BARRANCABERMEJ', '6008601127', PLACES).route).toBe('SANTA MARTA - BARRANCABERMEJA');
    // «BARRAN» es prefijo de dos lugares: no se adivina.
    expect(resolveExcelRoute('6008601127SANTAMARTA BARRAN', '6008601127', PLACES).route).toBeNull();
    expect(resolveExcelRoute('6008618966SANTAMARTA LAPINTADA', '6008618966', PLACES).route).toBeNull();
    expect(resolveExcelRoute('9999SANTAMARTA CARTAGENA', '6008601127', PLACES).route).toBeNull();
  });
});

describe('comparación con la versión del correo', () => {
  it('ignora diferencias de formato (ceros, código de ruta, volumen redondeado)', async () => {
    const [row] = await readEstadoCuenta(await book([{ ...base[1] as R, qty: 10213 }]));
    const { parsed, gallons } = rowToParsed(row as never, PLACES);
    expect(parsed.expenseNumber).toBe('0004225401');
    expect(parsed.driverCode).toBe('0091452469');
    expect(parsed.serviceDate).toBe('2026-11-14');
    const prev = {
      id: 'x', expense_number: '0004225401', service_date: '2026-11-14', purchase_doc: '4700001649', service_entry_sheet: '1005570789',
      net_value: '4412787.0000', currency: 'COP', plate_normalized: 'GQW429', transport_volume: '10212.9700', driver_code: '0091452469',
      route: 'C40434-SANTA MARTA - BARRANCABERMEJA', driver_name: 'X', loading_plant: null, remission_number: null, rate: '0', rate_raw: '0',
    };
    expect(diffWithPrevious(parsed, prev, gallons)).toEqual([]);
    expect(diffWithPrevious(parsed, { ...prev, transport_volume: '0.0000' }, gallons)).toEqual(['transport_volume']);
  });
});

describe('importación del estado de cuenta (PGlite)', () => {
  let db: Db;
  const storage = new MemoryStorage();
  const d = (): { db: Db; storage: MemoryStorage } => ({ db, storage });

  beforeAll(async () => {
    db = await newDb();
    for (const p of ['SANTA MARTA', 'VILLA DEL ROSARIO', 'BARRANCABERMEJA']) {
      await db.query(`insert into place_aliases (silog_name, terpel_name, silog_norm, terpel_norm, created_by) values ($1,$1,$1,$1,'t') on conflict do nothing`, [p]);
    }
  });
  afterAll(async () => { await db.close(); });

  it('rechaza un Excel sin las columnas esperadas', async () => {
    const bad = await book(base, HEADERS.filter((h) => h !== 'Hoja de entrada'));
    await expect(importEstadoCuenta(d(), { actor: 't', fileName: 'x.xlsx', data: bad })).rejects.toMatchObject({ code: 'EXCEL_MISSING_COLUMNS' });
    await expect(importEstadoCuenta(d(), { actor: 't', fileName: 'x.xlsx', data: Buffer.from('no es excel') })).rejects.toBeInstanceOf(AppError);
  });

  it('importa cada fila como un servicio, con avisos donde el Excel no es confiable', async () => {
    const r = await importEstadoCuenta(d(), { actor: 't', fileName: 'ELOGIA - ESTADO DE CUENTA.xlsx', data: await book(base) });
    expect(r.rows).toBe(4);
    expect(r.run.source).toBe('excel');
    expect(r.run.status).toBe('completed');
    expect(r.imported).toBe(2);
    expect(r.needsReview).toBe(2); // M3 y ruta no resuelta (LA PINTADA)
    const a = await db.query<{ transport_number: string; route: string | null; transport_volume: string | null; expense_number: string; template_variant: string }>(
      `select a.transport_number, a.route, a.transport_volume::text as transport_volume, a.expense_number, a.template_variant
         from services s join authorizations a on a.id = s.current_authorization_id order by 1`,
    );
    const by = Object.fromEntries(a.rows.map((x) => [x.transport_number, x]));
    expect(by['6008541324']?.route).toBe('SANTA MARTA - VILLA DEL ROSARIO');
    expect(by['6008541324']?.expense_number).toBe('0004246408');
    expect(by['6008541324']?.template_variant).toBe('excel');
    expect(by['6008611953']?.transport_volume).toBeNull();
    expect(by['6008618966']?.route).toBeNull();
    const codes = (await db.query<{ code: string }>(`select distinct code from import_issues where run_id = $1`, [r.run.id])).rows.map((x) => x.code);
    expect(codes).toEqual(expect.arrayContaining(['UNIT_NOT_GALLONS', 'ROUTE_UNRESOLVED', 'SOURCE_EXCEL']));
    expect(r.run.exportStatus).toBe('ready');
  });

  it('volver a subir el mismo archivo no crea nada (duplicados)', async () => {
    const before = await count(db, 'authorizations');
    const r = await importEstadoCuenta(d(), { actor: 't', fileName: 'otra vez.xlsx', data: await book(base) });
    expect(r.duplicates).toBe(4);
    expect(r.imported + r.needsReview).toBe(0);
    expect(await count(db, 'authorizations')).toBe(before);
  });

  it('un estado de cuenta acumulado: lo ya importado sin cambios es duplicado; lo corregido crea versión para revisar', async () => {
    const before = await count(db, 'authorizations');
    // Mismo transporte con la referencia escrita distinto, pero mismos datos confiables.
    const same = { ...base[0] as R, ref: '6008541324SANTAMARTA VILLADELROSARIO' };
    const corrected = { ...base[1] as R, net: 4412000, ref: '6008601127SANTAMARTA X' };
    const added: R = { t: '6008700001', date: new Date(Date.UTC(2026, 11, 1)), exp: '4300001', ref: '6008700001SANTAMARTA BARRANCABERMEJ', qty: 10001, net: 4300000, plate: 'AAA111', drv: '12345', hoja: '1005700001' };
    const r = await importEstadoCuenta(d(), { actor: 't', fileName: 'acumulado.xlsx', data: await book([same, corrected, added]) });
    expect(r.duplicates).toBe(1);
    expect(r.imported).toBe(1);
    expect(r.needsReview).toBe(1);
    expect(await count(db, 'authorizations')).toBe(before + 2);
    const cur = (await db.query<{ version: number; net_value: string; route: string | null }>(
      `select a.version, a.net_value::text as net_value, a.route from services s join authorizations a on a.id = s.current_authorization_id where s.transport_number = '6008601127'`,
    )).rows[0];
    expect(cur?.version).toBe(2);
    expect(Number(cur?.net_value)).toBe(4412000);
    // La ruta ilegible del Excel no borra la de la versión anterior.
    expect(cur?.route).toBe('SANTA MARTA - BARRANCABERMEJA');
    const issue = (await db.query<{ detail: string }>(`select detail from import_issues where run_id = $1 and code = 'CORRECTED_AUTHORIZATION'`, [r.run.id])).rows[0];
    expect(issue?.detail).toContain('net_value');
  });

  it('una fila que la base rechaza no tumba la carga; una fecha imposible no se acepta', async () => {
    await db.query(`create or replace function t_fail() returns trigger language plpgsql as $$ begin if new.transport_number = '6008700099' then raise exception 'boom' using errcode = '23514'; end if; return new; end $$`);
    await db.query(`create trigger t_fail before insert on authorizations for each row execute function t_fail()`);
    const bad: R = { t: '6008700099', date: new Date(Date.UTC(2026, 11, 2)), exp: '4300099', ref: '6008700099SANTAMARTA BARRANCABERMEJ', qty: 10002, net: 4300099, plate: 'AAA112', drv: '12346', hoja: '1005700099' };
    const ok: R = { ...bad, t: '6008700098', exp: '4300098', hoja: '1005700098' };
    const r = await importEstadoCuenta(d(), { actor: 't', fileName: 'EC ELOGIA.XLSX', data: await book([bad, ok]) });
    expect(r).toMatchObject({ rows: 2, errors: 1 });
    expect(r.imported + r.needsReview).toBe(1);
    const issue = (await db.query<{ detail: string }>(`select detail from import_issues where run_id = $1 and code = 'ROW_FAILED'`, [r.run.id])).rows[0];
    expect(issue?.detail).toContain('6008700099');
    await db.query('drop trigger t_fail on authorizations');
    // Un estado de cuenta puede abarcar más de un año (el correo limita a 366 días; el Excel no).
    const old: R = { ...ok, t: '6008700096', exp: '4300096', hoja: '1005700096', date: new Date(Date.UTC(2025, 0, 5)) };
    const r2 = await importEstadoCuenta(d(), { actor: 't', fileName: 'anual.xlsx', data: await book([old, { ...ok, t: '6008700095', exp: '4300095', hoja: '1005700095' }]) });
    expect(r2.rows).toBe(2);
    const row = { rowNumber: 2, values: { transport: '6008700097', startDate: '12/15/2026' }, raw: {} } as unknown as Parameters<typeof rowToParsed>[0];
    expect(rowToParsed(row, PLACES).parsed.serviceDate).toBeNull();
  });
});

