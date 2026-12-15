-- Facturación con el usuario de Silogtran de cada persona: la sesión web (cookies cifradas y bloqueo)
-- puede pertenecer a una cuenta de servicio (purpose) o a un usuario de la app (user_id), nunca a ambos.
alter table silog_web_sessions add column user_id uuid unique references app_users (id) on delete cascade;
alter table silog_web_sessions alter column purpose drop not null;
alter table silog_web_sessions add constraint silog_web_sessions_owner_check check ((user_id is null) <> (purpose is null));
