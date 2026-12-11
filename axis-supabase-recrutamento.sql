-- =====================================================================
-- AXIS — Recrutamento e Seleção / Portal de Pré-Admissão (trabalhe-conosco)
-- Rode no SQL Editor do Supabase DEPOIS de axis-supabase-setup.sql e axis-supabase-autocadastro.sql.
-- Pode ser executado várias vezes (idempotente). Não altera nenhuma tabela/função existente.
--
-- Arquitetura de segurança:
--   * Visitante (anon) NÃO tem acesso a nenhuma tabela. Só chama as funções rec_* abaixo (SECURITY DEFINER),
--     que validam tudo, limitam campos e aplicam limite de tentativas.
--   * Quem emite o "ticket" de inscrição e o código OTP é o servidor Node (service_role fica só lá),
--     depois de checar o Turnstile (anti-robô). O navegador nunca recebe service_role.
--   * Arquivos: buckets PRIVADOS (rec-fotos, rec-docs). O visitante só consegue ENVIAR (nunca ler/listar).
--     O RH vê por link temporário (createSignedUrl). Gestor só vê as vagas em rec_gestores.
-- =====================================================================

-- ---------- 0) Funções de permissão ----------
create or replace function public.rec_rh()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.axis_perfil() in ('rh','diretor','administrador','admin'), false)
$$;
grant execute on function public.rec_rh() to authenticated;

-- ---------- 1) Tabelas ----------
create table if not exists public.rec_config (
  id int primary key default 1 check (id = 1),
  foto_max_bytes int not null default 2097152,
  doc_max_bytes int not null default 5242880,
  retencao_meses_encerrados int not null default 6,   -- reprovados / desistência
  retencao_meses_admitidos int not null default 60,   -- após admissão o dado vai para a pasta do funcionário
  lgpd_versao text not null default '2026-01',
  sobre text not null default 'Somos a Prósperus, empresa de prestação de serviços com foco em pessoas, qualidade e responsabilidade.',
  orientacoes text not null default 'Preencha todos os campos com atenção.\nTenha em mãos um documento com CPF.\nSua foto deve ser nítida, de frente e com o rosto visível.\nGuarde o número de protocolo: ele será usado para enviar seus documentos, se você for selecionado.'
);
insert into public.rec_config (id) values (1) on conflict (id) do nothing;

create table if not exists public.rec_vagas (
  id uuid primary key default gen_random_uuid(),
  titulo text not null check (length(titulo) between 3 and 120),
  descricao text,
  requisitos text,
  cidade text, uf text, regiao text, turno text,
  quantidade int not null default 1,
  status text not null default 'aberta' check (status in ('aberta','pausada','encerrada')),
  publicada boolean not null default true,
  criado_por uuid, criado_em timestamptz not null default now(), atualizado_em timestamptz not null default now()
);

create table if not exists public.rec_gestores (      -- gestor só enxerga candidatos das vagas listadas aqui
  user_id uuid not null, vaga_id uuid not null references public.rec_vagas(id) on delete cascade,
  primary key (user_id, vaga_id)
);

create table if not exists public.rec_candidatos (
  id uuid primary key default gen_random_uuid(),
  nome text not null, dt_nasc date not null, cpf text not null unique,
  estado_civil text, telefone text not null, email text,
  cep text, uf text, cidade text, bairro text, logradouro text, numero text, complemento text,
  escolaridade text, experiencia text, cursos text, qualificacoes text,
  disponibilidade text, regiao_preferida text,
  foto_path text,
  lgpd_aceite_em timestamptz, lgpd_versao text,
  anonimizado boolean not null default false,
  criado_em timestamptz not null default now()
);

create table if not exists public.rec_candidaturas (
  id uuid primary key default gen_random_uuid(),
  protocolo text not null unique,
  candidato_id uuid not null references public.rec_candidatos(id) on delete cascade,
  vaga_id uuid not null references public.rec_vagas(id),
  status text not null default 'Inscrição recebida' check (status in (
    'Inscrição recebida','Em triagem','Entrevista agendada','Aguardando aprovação','Aprovado','Reprovado',
    'Aguardando documentação','Documentação em análise','Documentação pendente','Documentação validada',
    'Exame admissional agendado','Aguardando ASO','Admissão em andamento','Admitido','Encaminhado ao posto','Desistência')),
  etapa2_liberada boolean not null default false,
  observacoes text,                 -- anotação interna do RH (nunca vai ao candidato)
  func_id text,                     -- id em registros(colecao='func') depois de convertido
  criado_em timestamptz not null default now(), atualizado_em timestamptz not null default now()
);
create index if not exists rec_cand_vaga_idx on public.rec_candidaturas (vaga_id, status);
create index if not exists rec_cand_cid_idx on public.rec_candidaturas (candidato_id);

create table if not exists public.rec_historico (
  id bigint generated always as identity primary key,
  candidatura_id uuid not null references public.rec_candidaturas(id) on delete cascade,
  de text, para text not null, obs text,
  ator text not null default 'sistema' check (ator in ('rh','candidato','sistema')),
  usuario_id uuid, usuario_nome text, em timestamptz not null default now()
);
create index if not exists rec_hist_idx on public.rec_historico (candidatura_id, em);

create table if not exists public.rec_entrevistas (
  id uuid primary key default gen_random_uuid(),
  candidatura_id uuid not null references public.rec_candidaturas(id) on delete cascade,
  data_hora timestamptz not null, local text, tipo text default 'presencial', entrevistador text,
  status text not null default 'agendada' check (status in ('agendada','realizada','cancelada','faltou')),
  resultado text, obs text, criado_por uuid, criado_em timestamptz not null default now()
);

create table if not exists public.rec_doc_solicitacoes (   -- lista de documentos pedidos pelo RH a cada candidato
  id uuid primary key default gen_random_uuid(),
  candidatura_id uuid not null references public.rec_candidaturas(id) on delete cascade,
  rotulo text not null, obrigatorio boolean not null default true, observacao text,
  status text not null default 'pendente' check (status in ('pendente','enviado','validado','rejeitado')),
  criado_em timestamptz not null default now()
);
create index if not exists rec_sol_idx on public.rec_doc_solicitacoes (candidatura_id);

create table if not exists public.rec_documentos (
  id uuid primary key default gen_random_uuid(),
  candidatura_id uuid not null references public.rec_candidaturas(id) on delete cascade,
  solicitacao_id uuid references public.rec_doc_solicitacoes(id) on delete set null,
  rotulo text, nome_arquivo text, path text not null unique, mime text, tamanho int,
  status text not null default 'enviado' check (status in ('enviado','validado','rejeitado')),
  motivo text, validado_por uuid, enviado_em timestamptz not null default now()
);
create index if not exists rec_doc_idx on public.rec_documentos (candidatura_id);

-- ticket de inscrição: emitido só pelo servidor (depois do anti-robô). Pasta da foto = id do ticket.
create table if not exists public.rec_tickets (
  id uuid primary key default gen_random_uuid(), criado_em timestamptz not null default now(), usado boolean not null default false
);
-- OTP (só o hash do código é guardado) e sessões da etapa 2
create table if not exists public.rec_otp (
  id uuid primary key default gen_random_uuid(),
  candidatura_id uuid not null references public.rec_candidaturas(id) on delete cascade,
  canal text not null check (canal in ('whatsapp','email')),
  code_hash text not null, expira timestamptz not null, tentativas int not null default 0, usado boolean not null default false,
  criado_em timestamptz not null default now()
);
create table if not exists public.rec_sessoes (
  token uuid primary key default gen_random_uuid(),
  candidatura_id uuid not null references public.rec_candidaturas(id) on delete cascade,
  expira timestamptz not null, criado_em timestamptz not null default now()
);
create table if not exists public.rec_rate (chave text primary key, janela_ini timestamptz not null default now(), n int not null default 0);

create table if not exists public.rec_log (   -- trilha de auditoria das ações do RH
  id bigint generated always as identity primary key,
  em timestamptz not null default now(), user_id uuid, acao text not null, tabela text, registro text, detalhe jsonb
);
create index if not exists rec_log_idx on public.rec_log (em desc);

-- ---------- 2) RLS ----------
do $$ declare t text; begin
  foreach t in array array['rec_config','rec_vagas','rec_gestores','rec_candidatos','rec_candidaturas','rec_historico','rec_entrevistas',
    'rec_doc_solicitacoes','rec_documentos','rec_tickets','rec_otp','rec_sessoes','rec_rate','rec_log'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end $$;

-- gestor enxerga só vagas autorizadas
create or replace function public.rec_vaga_visivel(p_vaga uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.rec_rh() or exists (select 1 from public.rec_gestores g where g.user_id = auth.uid() and g.vaga_id = p_vaga)
$$;
create or replace function public.rec_cand_visivel(p_cand uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.rec_rh() or exists (select 1 from public.rec_candidaturas c join public.rec_gestores g on g.vaga_id = c.vaga_id
                                    where c.id = p_cand and g.user_id = auth.uid())
$$;
create or replace function public.rec_candidato_visivel(p_candidato uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.rec_rh() or exists (select 1 from public.rec_candidaturas c join public.rec_gestores g on g.vaga_id = c.vaga_id
                                    where c.candidato_id = p_candidato and g.user_id = auth.uid())
$$;
grant execute on function public.rec_vaga_visivel(uuid), public.rec_cand_visivel(uuid), public.rec_candidato_visivel(uuid) to authenticated;

drop policy if exists rec_config_r on public.rec_config;  create policy rec_config_r on public.rec_config for select to authenticated using (true);
drop policy if exists rec_config_w on public.rec_config;  create policy rec_config_w on public.rec_config for update to authenticated using (public.rec_rh()) with check (public.rec_rh());

drop policy if exists rec_vagas_r on public.rec_vagas;    create policy rec_vagas_r on public.rec_vagas for select to authenticated using (public.rec_vaga_visivel(id));
drop policy if exists rec_vagas_w on public.rec_vagas;    create policy rec_vagas_w on public.rec_vagas for all to authenticated using (public.rec_rh()) with check (public.rec_rh());

drop policy if exists rec_gest_r on public.rec_gestores;  create policy rec_gest_r on public.rec_gestores for select to authenticated using (public.rec_rh() or user_id = auth.uid());
drop policy if exists rec_gest_w on public.rec_gestores;  create policy rec_gest_w on public.rec_gestores for all to authenticated using (public.rec_rh()) with check (public.rec_rh());

drop policy if exists rec_cdt_r on public.rec_candidatos; create policy rec_cdt_r on public.rec_candidatos for select to authenticated using (public.rec_candidato_visivel(id));
drop policy if exists rec_cdt_w on public.rec_candidatos; create policy rec_cdt_w on public.rec_candidatos for update to authenticated using (public.rec_rh()) with check (public.rec_rh());

drop policy if exists rec_cnd_r on public.rec_candidaturas; create policy rec_cnd_r on public.rec_candidaturas for select to authenticated using (public.rec_vaga_visivel(vaga_id));
drop policy if exists rec_cnd_w on public.rec_candidaturas; create policy rec_cnd_w on public.rec_candidaturas for update to authenticated using (public.rec_rh()) with check (public.rec_rh());

drop policy if exists rec_his_r on public.rec_historico;  create policy rec_his_r on public.rec_historico for select to authenticated using (public.rec_cand_visivel(candidatura_id));
drop policy if exists rec_ent_r on public.rec_entrevistas; create policy rec_ent_r on public.rec_entrevistas for select to authenticated using (public.rec_cand_visivel(candidatura_id));
drop policy if exists rec_ent_w on public.rec_entrevistas; create policy rec_ent_w on public.rec_entrevistas for all to authenticated using (public.rec_rh()) with check (public.rec_rh());
drop policy if exists rec_sol_r on public.rec_doc_solicitacoes; create policy rec_sol_r on public.rec_doc_solicitacoes for select to authenticated using (public.rec_cand_visivel(candidatura_id));
drop policy if exists rec_doc_r on public.rec_documentos; create policy rec_doc_r on public.rec_documentos for select to authenticated using (public.rec_cand_visivel(candidatura_id));
drop policy if exists rec_log_r on public.rec_log;        create policy rec_log_r on public.rec_log for select to authenticated using (public.rec_rh());
-- rec_tickets, rec_otp, rec_sessoes, rec_rate: sem policy = ninguém (nem authenticated) lê; só funções SECURITY DEFINER e service_role.
-- Histórico/solicitações/documentos são escritos só pelas funções abaixo (sem policy de escrita).

-- ---------- 3) Utilitários ----------
create or replace function public.rec_cpf_ok(p text)
returns boolean language plpgsql immutable as $$
declare c text := regexp_replace(coalesce(p,''), '\D', '', 'g'); s int; d1 int; d2 int; i int;
begin
  if length(c) <> 11 or c ~ '^(\d)\1{10}$' then return false; end if;
  s := 0; for i in 1..9 loop s := s + substr(c,i,1)::int * (11 - i); end loop;
  d1 := (s * 10) % 11; if d1 = 10 then d1 := 0; end if;
  s := 0; for i in 1..10 loop s := s + substr(c,i,1)::int * (12 - i); end loop;
  d2 := (s * 10) % 11; if d2 = 10 then d2 := 0; end if;
  return d1 = substr(c,10,1)::int and d2 = substr(c,11,1)::int;
end $$;

create or replace function public.rec_ip() returns text language sql stable as $$
  select coalesce(nullif(trim(split_part(coalesce(nullif(current_setting('request.headers', true), '')::json ->> 'x-forwarded-for', ''), ',', 1)), ''), 'sem-ip')
$$;

-- limite por janela; devolve false quando estourou (não levanta erro, para o contador persistir)
create or replace function public.rec_limite(p_chave text, p_max int, p_janela_seg int)
returns boolean language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  insert into public.rec_rate as r (chave, janela_ini, n) values (p_chave, now(), 1)
  on conflict (chave) do update set
    n = case when r.janela_ini < now() - make_interval(secs => p_janela_seg) then 1 else r.n + 1 end,
    janela_ini = case when r.janela_ini < now() - make_interval(secs => p_janela_seg) then now() else r.janela_ini end
  returning n into v_n;
  return v_n <= p_max;
end $$;

create or replace function public.rec_hash(p_id uuid, p_cod text) returns text language sql immutable as $$
  select encode(sha256(convert_to(p_id::text || ':' || p_cod, 'utf8')), 'hex')
$$;

create or replace function public.rec_protocolo() returns text language plpgsql as $$
declare alf text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; r text := ''; b text; i int; p text;
begin
  loop
    r := ''; b := replace(gen_random_uuid()::text, '-', '');
    for i in 0..5 loop r := r || substr(alf, (('x' || substr(b, i*2+1, 2))::bit(8)::int % 32) + 1, 1); end loop;
    p := 'PA' || to_char(now() at time zone 'America/Sao_Paulo', 'YY') || '-' || r;
    exit when not exists (select 1 from public.rec_candidaturas where protocolo = p);
  end loop;
  return p;
end $$;

create or replace function public.rec_usuario_nome() returns text language sql stable security definer set search_path = public as $$
  select coalesce(nullif(auth.jwt() ->> 'email', ''), auth.uid()::text)
$$;

create or replace function public.rec_hist(p_cand uuid, p_de text, p_para text, p_obs text, p_ator text)
returns void language sql security definer set search_path = public as $$
  insert into public.rec_historico (candidatura_id, de, para, obs, ator, usuario_id, usuario_nome)
  values (p_cand, p_de, p_para, p_obs, p_ator, auth.uid(), case when p_ator = 'rh' then public.rec_usuario_nome() end)
$$;

-- auditoria de alterações feitas pela equipe (por token autenticado)
create or replace function public.rec_audit() returns trigger language plpgsql security definer set search_path = public as $$
declare v_reg text; v_campos text[];
begin
  if auth.uid() is null then return coalesce(new, old); end if;
  v_reg := coalesce((case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end) ->> 'id', '');
  if tg_op = 'UPDATE' then
    select array_agg(n.key) into v_campos from jsonb_each(to_jsonb(new)) n join jsonb_each(to_jsonb(old)) o on o.key = n.key where n.value is distinct from o.value;
    if v_campos is null then return new; end if;
  end if;
  insert into public.rec_log (user_id, acao, tabela, registro, detalhe)
  values (auth.uid(), tg_op, tg_table_name, v_reg, jsonb_build_object('campos', to_jsonb(v_campos)));
  return coalesce(new, old);
end $$;
do $$ declare t text; begin
  foreach t in array array['rec_vagas','rec_gestores','rec_candidatos','rec_candidaturas','rec_entrevistas','rec_documentos','rec_config'] loop
    execute format('drop trigger if exists %I on public.%I', 'trg_audit_' || t, t);
    execute format('create trigger %I after insert or update or delete on public.%I for each row execute function public.rec_audit()', 'trg_audit_' || t, t);
  end loop;
end $$;
create or replace function public.rec_touch() returns trigger language plpgsql as $$ begin new.atualizado_em := now(); return new; end $$;
drop trigger if exists trg_touch_cand on public.rec_candidaturas; create trigger trg_touch_cand before update on public.rec_candidaturas for each row execute function public.rec_touch();
drop trigger if exists trg_touch_vaga on public.rec_vagas;        create trigger trg_touch_vaga before update on public.rec_vagas for each row execute function public.rec_touch();

revoke all on function public.rec_hist(uuid,text,text,text,text) from public, anon, authenticated;
revoke all on function public.rec_limite(text,int,int) from public, anon, authenticated;
revoke all on function public.rec_protocolo() from public, anon, authenticated;
revoke all on function public.rec_usuario_nome() from public, anon, authenticated;

-- ---------- 4) Funções públicas (anon) ----------
create or replace function public.rec_portal_info()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'sobre', c.sobre, 'orientacoes', c.orientacoes, 'fotoMax', c.foto_max_bytes, 'docMax', c.doc_max_bytes, 'lgpd', c.lgpd_versao,
    'vagas', coalesce((select jsonb_agg(jsonb_build_object('id', v.id, 'titulo', v.titulo, 'descricao', v.descricao, 'requisitos', v.requisitos,
                'cidade', v.cidade, 'uf', v.uf, 'regiao', v.regiao, 'turno', v.turno) order by v.titulo)
              from public.rec_vagas v where v.status = 'aberta' and v.publicada), '[]'::jsonb))
  from public.rec_config c where c.id = 1
$$;
grant execute on function public.rec_portal_info() to anon, authenticated;

-- emitido SÓ pelo servidor (service_role) depois de validar o Turnstile
create or replace function public.rec_ticket_novo()
returns uuid language plpgsql security definer set search_path = public as $$
declare v uuid;
begin
  delete from public.rec_tickets where criado_em < now() - interval '1 day';
  insert into public.rec_tickets default values returning id into v; return v;
end $$;
revoke all on function public.rec_ticket_novo() from public, anon, authenticated;
grant execute on function public.rec_ticket_novo() to service_role;

create or replace function public.rec_ticket_ok(p uuid) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.rec_tickets where id = p and not usado and criado_em > now() - interval '3 hours')
$$;
grant execute on function public.rec_ticket_ok(uuid) to anon, authenticated;

create or replace function public.rec_enviar(p_ticket uuid, p_dados jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_cpf text; v_tel text; v_nasc date; v_vaga uuid; v_cand uuid; v_cid uuid; v_prot text; v_foto text; v_lgpd text; v_idade int;
begin
  if not public.rec_limite('env:' || public.rec_ip(), 8, 3600) then
    return jsonb_build_object('ok', false, 'erro', 'Muitas tentativas. Tente novamente mais tarde.'); end if;
  if p_dados is null or jsonb_typeof(p_dados) <> 'object' or length(p_dados::text) > 20000 then
    return jsonb_build_object('ok', false, 'erro', 'Dados inválidos.'); end if;
  if coalesce(p_dados->>'site', '') <> '' then  -- campo isca (honeypot) preenchido = robô; responde como se tivesse dado certo
    return jsonb_build_object('ok', true, 'protocolo', 'PA00-000000'); end if;
  if not public.rec_ticket_ok(p_ticket) then
    return jsonb_build_object('ok', false, 'erro', 'Sessão expirada. Recarregue a página e tente novamente.'); end if;

  v_cpf := regexp_replace(coalesce(p_dados->>'cpf',''), '\D', '', 'g');
  v_tel := regexp_replace(coalesce(p_dados->>'telefone',''), '\D', '', 'g');
  if coalesce(length(trim(p_dados->>'nome')), 0) < 5 or length(p_dados->>'nome') > 120 then
    return jsonb_build_object('ok', false, 'erro', 'Informe seu nome completo.'); end if;
  if not public.rec_cpf_ok(v_cpf) then return jsonb_build_object('ok', false, 'erro', 'CPF inválido.'); end if;
  if length(v_tel) not between 10 and 11 then return jsonb_build_object('ok', false, 'erro', 'Informe um telefone/WhatsApp válido com DDD.'); end if;
  if coalesce(p_dados->>'email','') <> '' and p_dados->>'email' !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    return jsonb_build_object('ok', false, 'erro', 'E-mail inválido.'); end if;
  begin v_nasc := (p_dados->>'dtNasc')::date; exception when others then v_nasc := null; end;
  v_idade := case when v_nasc is null then null else extract(year from age(current_date, v_nasc))::int end;
  if v_idade is null or v_idade < 16 or v_idade > 90 then return jsonb_build_object('ok', false, 'erro', 'Data de nascimento inválida.'); end if;
  if coalesce((p_dados->>'lgpd')::boolean, false) is not true then
    return jsonb_build_object('ok', false, 'erro', 'É necessário aceitar o aviso de privacidade.'); end if;
  begin v_vaga := (p_dados->>'vagaId')::uuid; exception when others then v_vaga := null; end;
  if v_vaga is null or not exists (select 1 from public.rec_vagas where id = v_vaga and status = 'aberta' and publicada) then
    return jsonb_build_object('ok', false, 'erro', 'Vaga indisponível. Escolha outra.'); end if;
  v_foto := p_dados->>'fotoPath';
  if v_foto is null or split_part(v_foto, '/', 1) <> p_ticket::text
     or not exists (select 1 from storage.objects where bucket_id = 'rec-fotos' and name = v_foto) then
    return jsonb_build_object('ok', false, 'erro', 'Envie sua foto para concluir.'); end if;
  select lgpd_versao into v_lgpd from public.rec_config where id = 1;

  select id into v_cid from public.rec_candidatos where cpf = v_cpf for update;
  if v_cid is null then   -- candidato novo: grava só os campos permitidos (corte de tamanho por campo)
    insert into public.rec_candidatos (nome, dt_nasc, cpf, estado_civil, telefone, email, cep, uf, cidade, bairro, logradouro, numero, complemento,
        escolaridade, experiencia, cursos, qualificacoes, disponibilidade, regiao_preferida, foto_path, lgpd_aceite_em, lgpd_versao)
    values (left(trim(p_dados->>'nome'),120), v_nasc, v_cpf, left(p_dados->>'estadoCivil',30), v_tel, nullif(left(lower(trim(p_dados->>'email')),120),''),
        left(regexp_replace(coalesce(p_dados->>'cep',''),'\D','','g'),8), left(upper(p_dados->>'uf'),2), left(p_dados->>'cidade',80), left(p_dados->>'bairro',80),
        left(p_dados->>'logradouro',120), left(p_dados->>'numero',15), left(p_dados->>'complemento',60),
        left(p_dados->>'escolaridade',60), left(p_dados->>'experiencia',2000), left(p_dados->>'cursos',1000), left(p_dados->>'qualificacoes',1000),
        left(p_dados->>'disponibilidade',200), left(p_dados->>'regiaoPreferida',120), v_foto, now(), v_lgpd)
    returning id into v_cid;
  else  -- já existia: NÃO sobrescreve dados (quem digita o CPF de outra pessoa não consegue alterar o cadastro dela)
    update public.rec_candidatos set foto_path = coalesce(foto_path, v_foto), anonimizado = false where id = v_cid;
  end if;
  if exists (select 1 from public.rec_candidaturas where candidato_id = v_cid and vaga_id = v_vaga
             and status not in ('Reprovado','Desistência','Admitido')) then
    return jsonb_build_object('ok', false, 'erro', 'Já existe uma inscrição sua em andamento para esta vaga.'); end if;

  v_prot := public.rec_protocolo();
  insert into public.rec_candidaturas (protocolo, candidato_id, vaga_id) values (v_prot, v_cid, v_vaga) returning id into v_cand;
  perform public.rec_hist(v_cand, null, 'Inscrição recebida', 'Inscrição pelo portal Trabalhe Conosco', 'candidato');
  update public.rec_tickets set usado = true where id = p_ticket;
  return jsonb_build_object('ok', true, 'protocolo', v_prot);
end $$;
grant execute on function public.rec_enviar(uuid, jsonb) to anon, authenticated;

-- Etapa 2: o servidor gera o código (service_role) e o envia por WhatsApp/e-mail; aqui só fica o hash.
create or replace function public.rec_otp_gerar(p_protocolo text, p_canal text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare c record; v_id uuid := gen_random_uuid(); v_cod text; v_dest text;
begin
  select ca.id, ca.etapa2_liberada, ca.status, cd.telefone, cd.email into c from public.rec_candidaturas ca
    join public.rec_candidatos cd on cd.id = ca.candidato_id where ca.protocolo = upper(trim(p_protocolo));
  if c.id is null or not c.etapa2_liberada then return jsonb_build_object('ok', false); end if;
  if p_canal = 'email' and c.email is null then p_canal := 'whatsapp'; end if;
  if p_canal not in ('whatsapp','email') then p_canal := 'whatsapp'; end if;
  if not public.rec_limite('otpg:' || c.id::text, 4, 900) then return jsonb_build_object('ok', false); end if;
  v_cod := lpad((('x' || substr(replace(gen_random_uuid()::text,'-',''),1,8))::bit(32)::bigint % 1000000)::text, 6, '0');
  v_dest := case when p_canal = 'email' then c.email else c.telefone end;
  update public.rec_otp set usado = true where candidatura_id = c.id and not usado;
  insert into public.rec_otp (id, candidatura_id, canal, code_hash, expira) values (v_id, c.id, p_canal, public.rec_hash(v_id, v_cod), now() + interval '10 minutes');
  return jsonb_build_object('ok', true, 'canal', p_canal, 'destino', v_dest, 'codigo', v_cod);
end $$;
revoke all on function public.rec_otp_gerar(text, text) from public, anon, authenticated;
grant execute on function public.rec_otp_gerar(text, text) to service_role;

create or replace function public.rec_otp_validar(p_protocolo text, p_codigo text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_cand uuid; o record; v_tok uuid;
begin
  if not public.rec_limite('otpv-ip:' || public.rec_ip(), 30, 3600) then
    return jsonb_build_object('ok', false, 'erro', 'Muitas tentativas. Aguarde um pouco.'); end if;
  select id into v_cand from public.rec_candidaturas where protocolo = upper(trim(p_protocolo)) and etapa2_liberada;
  if v_cand is null then return jsonb_build_object('ok', false, 'erro', 'Protocolo ou código inválido.'); end if;
  select * into o from public.rec_otp where candidatura_id = v_cand and not usado and expira > now() order by criado_em desc limit 1 for update;
  if o.id is null then return jsonb_build_object('ok', false, 'erro', 'Código vencido. Solicite um novo.'); end if;
  if o.tentativas >= 5 then return jsonb_build_object('ok', false, 'erro', 'Código bloqueado por tentativas. Solicite um novo.'); end if;
  if public.rec_hash(o.id, regexp_replace(coalesce(p_codigo,''), '\D', '', 'g')) <> o.code_hash then
    update public.rec_otp set tentativas = tentativas + 1 where id = o.id;
    return jsonb_build_object('ok', false, 'erro', 'Protocolo ou código inválido.');
  end if;
  update public.rec_otp set usado = true where id = o.id;
  insert into public.rec_sessoes (candidatura_id, expira) values (v_cand, now() + interval '2 hours') returning token into v_tok;
  return jsonb_build_object('ok', true, 'token', v_tok, 'candidaturaId', v_cand);
end $$;
grant execute on function public.rec_otp_validar(text, text) to anon, authenticated;

create or replace function public.rec_sessao_cand(p_token uuid) returns uuid language sql stable security definer set search_path = public as $$
  select candidatura_id from public.rec_sessoes where token = p_token and expira > now()
$$;
grant execute on function public.rec_sessao_cand(uuid) to anon, authenticated;

create or replace function public.rec_etapa2_info(p_token uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_cand uuid := public.rec_sessao_cand(p_token); r jsonb;
begin
  if v_cand is null then return jsonb_build_object('ok', false, 'erro', 'Sessão expirada. Valide seu código novamente.'); end if;
  select jsonb_build_object('ok', true, 'candidaturaId', ca.id, 'protocolo', ca.protocolo, 'status', ca.status, 'nome', split_part(cd.nome, ' ', 1),
      'vaga', v.titulo, 'docMax', (select doc_max_bytes from public.rec_config where id = 1),
      'solicitacoes', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'rotulo', s.rotulo, 'obrigatorio', s.obrigatorio, 'observacao', s.observacao, 'status', s.status,
            'motivo', (select d.motivo from public.rec_documentos d where d.solicitacao_id = s.id and d.status = 'rejeitado' order by d.enviado_em desc limit 1)) order by s.criado_em)
          from public.rec_doc_solicitacoes s where s.candidatura_id = ca.id), '[]'::jsonb))
    into r
    from public.rec_candidaturas ca join public.rec_candidatos cd on cd.id = ca.candidato_id join public.rec_vagas v on v.id = ca.vaga_id where ca.id = v_cand;
  return r;
end $$;
grant execute on function public.rec_etapa2_info(uuid) to anon, authenticated;

create or replace function public.rec_doc_registrar(p_token uuid, p_solic uuid, p_path text, p_nome text, p_mime text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_cand uuid := public.rec_sessao_cand(p_token); v_st text; v_size bigint; v_max int; s record; v_pend int;
begin
  if v_cand is null then return jsonb_build_object('ok', false, 'erro', 'Sessão expirada.'); end if;
  if not public.rec_limite('doc:' || v_cand::text, 60, 86400) then return jsonb_build_object('ok', false, 'erro', 'Limite diário de envios atingido.'); end if;
  select status into v_st from public.rec_candidaturas where id = v_cand;
  if v_st not in ('Aguardando documentação','Documentação em análise','Documentação pendente') then
    return jsonb_build_object('ok', false, 'erro', 'O envio de documentos não está aberto para este protocolo.'); end if;
  select * into s from public.rec_doc_solicitacoes where id = p_solic and candidatura_id = v_cand;
  if s.id is null then return jsonb_build_object('ok', false, 'erro', 'Documento não solicitado.'); end if;
  if s.status = 'validado' then return jsonb_build_object('ok', false, 'erro', 'Este documento já foi validado.'); end if;
  if p_mime not in ('application/pdf','image/jpeg','image/png') then return jsonb_build_object('ok', false, 'erro', 'Formato não permitido (PDF, JPG ou PNG).'); end if;
  if split_part(p_path, '/', 1) <> v_cand::text then return jsonb_build_object('ok', false, 'erro', 'Caminho inválido.'); end if;
  select (metadata->>'size')::bigint into v_size from storage.objects where bucket_id = 'rec-docs' and name = p_path;
  if v_size is null then return jsonb_build_object('ok', false, 'erro', 'Arquivo não encontrado. Tente enviar novamente.'); end if;
  select doc_max_bytes into v_max from public.rec_config where id = 1;
  if v_size > v_max then return jsonb_build_object('ok', false, 'erro', 'Arquivo acima do tamanho permitido.'); end if;
  insert into public.rec_documentos (candidatura_id, solicitacao_id, rotulo, nome_arquivo, path, mime, tamanho)
    values (v_cand, s.id, s.rotulo, left(regexp_replace(coalesce(p_nome,'arquivo'), '[^\w\.\- ]', '_', 'g'), 120), p_path, p_mime, v_size);
  update public.rec_doc_solicitacoes set status = 'enviado' where id = s.id;
  select count(*) into v_pend from public.rec_doc_solicitacoes where candidatura_id = v_cand and obrigatorio and status in ('pendente','rejeitado');
  if v_pend = 0 and v_st <> 'Documentação em análise' then
    update public.rec_candidaturas set status = 'Documentação em análise' where id = v_cand;
    perform public.rec_hist(v_cand, v_st, 'Documentação em análise', 'Candidato enviou todos os documentos obrigatórios', 'candidato');
  end if;
  return jsonb_build_object('ok', true, 'faltam', v_pend);
end $$;
grant execute on function public.rec_doc_registrar(uuid, uuid, text, text, text) to anon, authenticated;

-- ---------- 5) Funções do RH ----------
create or replace function public.rec_mudar_status(p_cand uuid, p_status text, p_obs text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_old text; v_n int;
begin
  if not public.rec_rh() then return jsonb_build_object('ok', false, 'erro', 'Sem permissão.'); end if;
  select status into v_old from public.rec_candidaturas where id = p_cand for update;
  if v_old is null then return jsonb_build_object('ok', false, 'erro', 'Candidatura não encontrada.'); end if;
  update public.rec_candidaturas set status = p_status where id = p_cand;  -- o CHECK valida os 16 status
  if p_status = 'Aguardando documentação' then
    update public.rec_candidaturas set etapa2_liberada = true where id = p_cand;
    select count(*) into v_n from public.rec_doc_solicitacoes where candidatura_id = p_cand;
    if v_n = 0 then
      insert into public.rec_doc_solicitacoes (candidatura_id, rotulo, obrigatorio) values
        (p_cand, 'RG ou CNH (frente e verso)', true), (p_cand, 'CPF', true), (p_cand, 'Comprovante de residência', true),
        (p_cand, 'Carteira de Trabalho (CTPS)', true), (p_cand, 'Título de eleitor', false), (p_cand, 'Certificado de escolaridade', false);
    end if;
  end if;
  perform public.rec_hist(p_cand, v_old, p_status, p_obs, 'rh');
  return jsonb_build_object('ok', true);
end $$;
grant execute on function public.rec_mudar_status(uuid, text, text) to authenticated;

create or replace function public.rec_solicitar_doc(p_cand uuid, p_rotulo text, p_obs text default null, p_obrig boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_st text;
begin
  if not public.rec_rh() then return jsonb_build_object('ok', false, 'erro', 'Sem permissão.'); end if;
  if coalesce(length(trim(p_rotulo)),0) < 2 then return jsonb_build_object('ok', false, 'erro', 'Informe o nome do documento.'); end if;
  select status into v_st from public.rec_candidaturas where id = p_cand and etapa2_liberada;
  if v_st is null then return jsonb_build_object('ok', false, 'erro', 'Libere a etapa de documentos primeiro.'); end if;
  insert into public.rec_doc_solicitacoes (candidatura_id, rotulo, observacao, obrigatorio) values (p_cand, left(trim(p_rotulo),100), left(p_obs,300), p_obrig);
  if v_st in ('Documentação em análise','Documentação validada') then
    update public.rec_candidaturas set status = 'Documentação pendente' where id = p_cand;
    perform public.rec_hist(p_cand, v_st, 'Documentação pendente', 'Documento adicional solicitado: ' || left(trim(p_rotulo),100), 'rh');
  end if;
  return jsonb_build_object('ok', true);
end $$;
grant execute on function public.rec_solicitar_doc(uuid, text, text, boolean) to authenticated;

create or replace function public.rec_avaliar_doc(p_doc uuid, p_ok boolean, p_motivo text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare d record; v_st text; v_pend int;
begin
  if not public.rec_rh() then return jsonb_build_object('ok', false, 'erro', 'Sem permissão.'); end if;
  select * into d from public.rec_documentos where id = p_doc; if d.id is null then return jsonb_build_object('ok', false, 'erro', 'Documento não encontrado.'); end if;
  if not p_ok and coalesce(length(trim(p_motivo)),0) < 3 then return jsonb_build_object('ok', false, 'erro', 'Informe o motivo da recusa.'); end if;
  update public.rec_documentos set status = case when p_ok then 'validado' else 'rejeitado' end, motivo = case when p_ok then null else left(p_motivo,300) end, validado_por = auth.uid() where id = p_doc;
  if d.solicitacao_id is not null then update public.rec_doc_solicitacoes set status = case when p_ok then 'validado' else 'rejeitado' end where id = d.solicitacao_id; end if;
  select status into v_st from public.rec_candidaturas where id = d.candidatura_id;
  if not p_ok then
    if v_st <> 'Documentação pendente' then
      update public.rec_candidaturas set status = 'Documentação pendente' where id = d.candidatura_id;
      perform public.rec_hist(d.candidatura_id, v_st, 'Documentação pendente', coalesce(d.rotulo,'Documento') || ' recusado: ' || left(p_motivo,200), 'rh');
    end if;
  else
    select count(*) into v_pend from public.rec_doc_solicitacoes where candidatura_id = d.candidatura_id and obrigatorio and status <> 'validado';
    if v_pend = 0 and v_st <> 'Documentação validada' then
      update public.rec_candidaturas set status = 'Documentação validada' where id = d.candidatura_id;
      perform public.rec_hist(d.candidatura_id, v_st, 'Documentação validada', 'Todos os documentos obrigatórios validados', 'rh');
    end if;
  end if;
  return jsonb_build_object('ok', true);
end $$;
grant execute on function public.rec_avaliar_doc(uuid, boolean, text) to authenticated;

create or replace function public.rec_path_visivel(p_path text)
returns boolean language sql stable security definer set search_path = public as $$
  select public.rec_rh()
      or exists (select 1 from public.rec_candidatos cd where cd.foto_path = p_path and public.rec_candidato_visivel(cd.id))
      or exists (select 1 from public.rec_documentos d where d.path = p_path and public.rec_cand_visivel(d.candidatura_id))
$$;
grant execute on function public.rec_path_visivel(text) to authenticated;

-- registra no log quando alguém abre foto/documento (dado pessoal)
create or replace function public.rec_log_acesso(p_path text)
returns void language sql security definer set search_path = public as $$
  insert into public.rec_log (user_id, acao, tabela, registro) select auth.uid(), 'VER_ARQUIVO', 'storage', p_path where public.rec_path_visivel(p_path)
$$;
grant execute on function public.rec_log_acesso(text) to authenticated;


create or replace function public.rec_dashboard()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'total', (select count(*) from public.rec_candidaturas c where public.rec_vaga_visivel(c.vaga_id)),
    'porStatus', coalesce((select jsonb_object_agg(status, n) from (select status, count(*) n from public.rec_candidaturas c where public.rec_vaga_visivel(c.vaga_id) group by status) x), '{}'::jsonb),
    'porVaga', coalesce((select jsonb_agg(jsonb_build_object('vaga', t, 'n', n) order by n desc) from (select v.titulo t, count(*) n from public.rec_candidaturas c join public.rec_vagas v on v.id = c.vaga_id where public.rec_vaga_visivel(c.vaga_id) group by v.titulo) y), '[]'::jsonb),
    'ultimos7', (select count(*) from public.rec_candidaturas c where public.rec_vaga_visivel(c.vaga_id) and c.criado_em > now() - interval '7 days'),
    'vagasAbertas', (select count(*) from public.rec_vagas v where v.status = 'aberta' and public.rec_vaga_visivel(v.id)))
$$;
grant execute on function public.rec_dashboard() to authenticated;

-- Converte candidato admitido em funcionário (coleção 'func' do AXIS) — o RH completa o restante na ficha.
create or replace function public.rec_converter_func(p_cand uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare c record; v_id text := gen_random_uuid()::text;
begin
  if not public.rec_rh() then return jsonb_build_object('ok', false, 'erro', 'Sem permissão.'); end if;
  select ca.id, ca.func_id, cd.* into c from public.rec_candidaturas ca join public.rec_candidatos cd on cd.id = ca.candidato_id where ca.id = p_cand;
  if c.id is null then return jsonb_build_object('ok', false, 'erro', 'Candidatura não encontrada.'); end if;
  if c.func_id is not null then return jsonb_build_object('ok', false, 'erro', 'Já convertido em funcionário.'); end if;
  if exists (select 1 from public.registros where colecao = 'func' and regexp_replace(coalesce(dados->>'cpf',''), '\D', '', 'g') = c.cpf) then
    return jsonb_build_object('ok', false, 'erro', 'Já existe funcionário com este CPF.'); end if;
  insert into public.registros (colecao, id, dados) values ('func', v_id, jsonb_strip_nulls(jsonb_build_object(
    'nome', c.nome, 'cpf', c.cpf, 'dtNasc', to_char(c.dt_nasc, 'YYYY-MM-DD'), 'tel', c.telefone, 'email', c.email, 'cep', c.cep,
    'logradouro', c.logradouro, 'nr', c.numero, 'compl', c.complemento, 'bairro', c.bairro, 'uf', c.uf, 'cidEnd', c.cidade,
    'months', '{}'::jsonb, 'esocial', jsonb_build_object('st', 'pendente'), 'origem', 'recrutamento', 'conferido', false)));
  update public.rec_candidaturas set func_id = v_id where id = p_cand;
  perform public.rec_hist(p_cand, null, 'Admissão em andamento', 'Cadastro de funcionário criado a partir do recrutamento', 'rh');
  return jsonb_build_object('ok', true, 'funcId', v_id);
end $$;
grant execute on function public.rec_converter_func(uuid) to authenticated;

-- ---------- 6) Retenção / descarte (LGPD) ----------
-- Lista os arquivos e candidatos elegíveis ao descarte (usado pelo servidor, que apaga os arquivos e depois chama rec_expurgar).
create or replace function public.rec_expurgo_listar()
returns jsonb language sql stable security definer set search_path = public as $$
  with cfg as (select * from public.rec_config where id = 1),
  elegiveis as (
    select cd.id from public.rec_candidatos cd, cfg
    where not cd.anonimizado
      and not exists (select 1 from public.rec_candidaturas c where c.candidato_id = cd.id and c.status not in ('Reprovado','Desistência'))
      and (select max(c.atualizado_em) from public.rec_candidaturas c where c.candidato_id = cd.id) < now() - make_interval(months => cfg.retencao_meses_encerrados))
  select jsonb_build_object('candidatos', coalesce((select jsonb_agg(id) from elegiveis), '[]'::jsonb),
    'arquivos', coalesce((select jsonb_agg(p) from (
        select foto_path p from public.rec_candidatos where id in (select id from elegiveis) and foto_path is not null
        union all select d.path from public.rec_documentos d join public.rec_candidaturas c on c.id = d.candidatura_id where c.candidato_id in (select id from elegiveis)) z), '[]'::jsonb))
$$;
revoke all on function public.rec_expurgo_listar() from public, anon, authenticated;
grant execute on function public.rec_expurgo_listar() to service_role;

-- Anonimiza o candidato (mantém só o registro estatístico) e remove documentos/OTP/sessões. Chamar DEPOIS de apagar os arquivos.
create or replace function public.rec_expurgar(p_ids uuid[])
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  delete from public.rec_documentos where candidatura_id in (select id from public.rec_candidaturas where candidato_id = any (p_ids));
  delete from public.rec_doc_solicitacoes where candidatura_id in (select id from public.rec_candidaturas where candidato_id = any (p_ids));
  delete from public.rec_otp where candidatura_id in (select id from public.rec_candidaturas where candidato_id = any (p_ids));
  delete from public.rec_sessoes where candidatura_id in (select id from public.rec_candidaturas where candidato_id = any (p_ids));
  update public.rec_candidaturas set observacoes = null where candidato_id = any (p_ids);
  update public.rec_candidatos set nome = 'Candidato anonimizado', cpf = 'anon-' || id::text, telefone = '', email = null, cep = null, logradouro = null, numero = null,
    complemento = null, bairro = null, experiencia = null, cursos = null, qualificacoes = null, foto_path = null, anonimizado = true
    where id = any (p_ids);
  get diagnostics n = row_count;
  insert into public.rec_log (acao, tabela, detalhe) values ('EXPURGO', 'rec_candidatos', jsonb_build_object('qtd', n));
  return n;
end $$;
revoke all on function public.rec_expurgar(uuid[]) from public, anon, authenticated;
grant execute on function public.rec_expurgar(uuid[]) to service_role;

-- ---------- 7) Storage (buckets privados) ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('rec-fotos', 'rec-fotos', false, 2097152, array['image/jpeg','image/png']),
  ('rec-docs',  'rec-docs',  false, 5242880, array['application/pdf','image/jpeg','image/png'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- visitante só ENVIA: foto na pasta do ticket (1 arquivo por ticket); documento na pasta da candidatura com sessão válida
drop policy if exists rec_foto_anon on storage.objects;
create policy rec_foto_anon on storage.objects for insert to anon
  with check (bucket_id = 'rec-fotos' and (storage.foldername(name))[1] ~ '^[0-9a-f-]{36}$'
    and public.rec_ticket_ok(((storage.foldername(name))[1])::uuid)
    and not exists (select 1 from storage.objects o where o.bucket_id = 'rec-fotos' and (storage.foldername(o.name))[1] = (storage.foldername(name))[1]));

create or replace function public.rec_sessao_pasta_ok(p_pasta text)
returns boolean language sql stable security definer set search_path = public as $$
  select p_pasta ~ '^[0-9a-f-]{36}$' and exists (select 1 from public.rec_sessoes s join public.rec_candidaturas c on c.id = s.candidatura_id
     where s.candidatura_id::text = p_pasta and s.expira > now() and c.etapa2_liberada)
$$;
grant execute on function public.rec_sessao_pasta_ok(text) to anon, authenticated;
drop policy if exists rec_doc_anon on storage.objects;
create policy rec_doc_anon on storage.objects for insert to anon
  with check (bucket_id = 'rec-docs' and public.rec_sessao_pasta_ok((storage.foldername(name))[1]));

drop policy if exists rec_storage_rh on storage.objects;
create policy rec_storage_rh on storage.objects for select to authenticated
  using (bucket_id in ('rec-fotos','rec-docs') and public.rec_path_visivel(name));
drop policy if exists rec_storage_rh_del on storage.objects;
create policy rec_storage_rh_del on storage.objects for delete to authenticated
  using (bucket_id in ('rec-fotos','rec-docs') and public.rec_rh());
