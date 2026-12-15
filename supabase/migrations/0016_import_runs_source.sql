-- Origen de la importación: correo (Graph) o estado de cuenta Excel subido por un usuario.
alter table import_runs add column source text not null default 'mail' check (source in ('mail', 'excel'));
alter table import_runs add column file_name text;
