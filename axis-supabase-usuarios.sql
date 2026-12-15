-- AXIS — usuários, foto e permissões por módulo e por TELA (inclui as telas Documentos da admissão e Prontuário) (SQL Editor > New query > Run). Pode rodar mais de uma vez.
-- Depois de rodar, os usuários sem permissões definidas continuam funcionando como antes (pelo perfil),
-- e quem já tinha permissões por módulo continua igual: a escolha por tela só vale onde for marcada.

-- 1) Colunas da tabela de usuários
alter table public.usuarios add column if not exists permissoes jsonb not null default '{}'::jsonb;  -- {"operacional":"editar","pessoas":"editar","_telas":{"pessoas":{"crach":"editar","sup":"editar"}}}
alter table public.usuarios add column if not exists empresas jsonb not null default '[]'::jsonb;     -- [] = todas; ["D&F Facilities"] = só essa
alter table public.usuarios add column if not exists foto text;                                       -- foto da pessoa (imagem pequena, 256 px)
-- (a foto dos FUNCIONÁRIOS fica em registros, coleção "funcfoto", um registro por funcionário)
alter table public.usuarios add column if not exists criado_em timestamptz default now();
alter table public.usuarios add column if not exists atualizado_em timestamptz default now();
alter table public.usuarios add column if not exists atualizado_por text;

-- 2) Cadastro do usuário logado (uma linha) usado pelas regras abaixo
create or replace function public.axis_eu()
returns table(perfil text, permissoes jsonb, empresas jsonb)
language sql stable security definer set search_path = public as $$
  select lower(perfil::text), coalesce(permissoes, '{}'::jsonb), coalesce(empresas, '[]'::jsonb)
  from public.usuarios
  where (id::text = auth.uid()::text or lower(email::text) = lower(auth.jwt() ->> 'email')) and ativo is true
  limit 1
$$;
grant execute on function public.axis_eu() to authenticated;

-- 3) Qual módulo do menu cada coleção pertence
create or replace function public.axis_modulo(col text)
returns text language sql immutable as $$
  select case
    when col = 'contracts' then 'contratos'
    when col = 'bids' then 'licitacoes'
    when col in ('crm', 'docs') then 'comercial'
    when col = 'juridico' then 'juridico'
    when col in ('nf', 'receber', 'pagar') then 'financeiro'
    when col in ('func', 'ben', 'benvt', 'bence', 'benas', 'benped', 'bencfg', 'admcfg', 'funcfoto', 'prontuario', 'prontcfg')
      or col like 'folha%' then 'pessoas'
    when col like 'sup\_%' then 'suprimentos'
    when col like 'vc\_%' then 'veiculos'
    when col like 'op%' then 'operacional'
    when col = 'config' then 'administracao'
    else null
  end
$$;

-- 4) Quais coleções cada TELA usa (para a permissão por tela). Tela fora desta lista = o módulo inteiro dela.
create or replace function public.axis_tela_cols(tela text)
returns text[] language sql immutable as $$
  select case tela
    when 'fun'     then array['func', 'funcfoto']
    when 'folha'   then array['func', 'folha%']
    when 'ben'     then array['func', 'ben', 'benvt', 'bence', 'benas', 'benped', 'bencfg', 'pagar']
    when 'crach'   then array['func', 'funcfoto']                                        -- crachá usa a foto do cadastro e grava a emissão na ficha
    when 'sup'     then array['func', 'sup\_entregas', 'sup\_movs', 'sup\_itens', 'sup\_kits']  -- uniformes e EPIs + termo
    when 'ponto'   then array['func']
    when 'admdoc'  then array['func', 'admcfg', 'funcfoto']                                         -- documentos da admissão
    when 'pront'   then array['func', 'prontuario', 'prontcfg']                                     -- prontuário (documentos do funcionário)
    when 'sp'      then array['sup\_%']
    when 'sp_req'  then array['sup\_req', 'sup\_itens']
    when 'sp_cot'  then array['sup\_cot', 'sup\_forn', 'sup\_itens', 'sup\_req']
    when 'sp_ped'  then array['sup\_ped', 'sup\_forn', 'sup\_itens', 'sup\_movs', 'sup\_cot', 'pagar']
    when 'sp_forn' then array['sup\_forn']
    when 'sp_est'  then array['sup\_itens', 'sup\_movs', 'sup\_kits']
    when 'sp_epi'  then array['func', 'sup\_entregas', 'sup\_itens', 'sup\_movs']
    when 'sp_pat'  then array['func', 'sup\_pat']
    when 'rec'     then array['receber']
    when 'pag'     then array['pagar']
    when 'nf'      then array['nf']
    when 'cont'    then array['contracts']
    when 'lic'     then array['bids']
    when 'radar'   then array['bids']
    when 'agenda'  then array['bids']
    when 'crm'     then array['crm']
    when 'doc'     then array['docs']
    when 'jur'     then array['juridico']
    when 'cf'      then array['config']
    when 'vc'       then array['vc\_%']
    when 'vc_frota' then array['vc\_veic', 'vc\_abast', 'vc\_manut', 'vc\_multa']
    when 'vc_abast' then array['vc\_abast', 'vc\_veic', 'vc\_cond']
    when 'vc_manut' then array['vc\_manut', 'vc\_veic']
    when 'vc_multa' then array['vc\_multa', 'vc\_veic', 'vc\_cond']
    when 'vc_cond'  then array['vc\_cond', 'vc\_multa', 'vc\_veic']
    else null
  end
$$;

create or replace function public.axis_nivel(n text)
returns int language sql immutable as $$ select case n when 'editar' then 2 when 'ver' then 1 else 0 end $$;

-- 5) Regra de acesso: permissões do usuário (módulo e telas) quando definidas; senão, a regra antiga pelo perfil
create or replace function public.axis_pode(col text, escrita boolean default false)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare u record; m text; t jsonb; k text; tv record; pats text[]; best int := 0; lv int;
begin
  select * into u from public.axis_eu();
  if u is null or u.perfil is null then return false; end if;
  if u.perfil in ('diretor', 'administrador', 'admin') then return true; end if;
  m := public.axis_modulo(col);
  if u.permissoes <> '{}'::jsonb then
    if m is null then return not escrita or col not in ('config'); end if;
    t := coalesce(u.permissoes -> '_telas', '{}'::jsonb);
    if jsonb_typeof(t) <> 'object' then t := '{}'::jsonb; end if;
    /* módulo sem telas escolhidas: vale o nível do módulo inteiro */
    if not (t ? m) then best := public.axis_nivel(coalesce(u.permissoes ->> m, 'nenhum')); end if;
    /* telas escolhidas (de qualquer módulo) que usam esta coleção */
    for k in select jsonb_object_keys(t) loop
      if jsonb_typeof(t -> k) <> 'object' then continue; end if;
      for tv in select key, value #>> '{}' as v from jsonb_each(t -> k) loop
        pats := public.axis_tela_cols(tv.key);
        if (pats is null and k = m) or (pats is not null and col like any(pats)) then
          lv := public.axis_nivel(tv.v);
          if lv > best then best := lv; end if;
        end if;
      end loop;
    end loop;
    /* o operacional precisa ler o cadastro de funcionários para alocar e cobrir */
    if col = 'func' and not escrita and best = 0 and coalesce(u.permissoes ->> 'operacional', 'nenhum') <> 'nenhum' then return true; end if;
    return case when best >= 2 then true when best = 1 then not escrita else false end;
  end if;
  /* regra antiga, pelo perfil */
  return case
    when u.perfil = 'conselho' then (not escrita) and col in ('contracts','bids','docs','juridico','receber','config')
    when col = 'juridico' then u.perfil in ('juridico','jurídico')
    when col in ('nf','receber','pagar') then u.perfil = 'financeiro'
    when col in ('func', 'prontuario', 'prontcfg') then u.perfil in ('rh','financeiro')
    when col = 'config' and escrita then false
    else true
  end;
end $$;
grant execute on function public.axis_pode(text, boolean) to authenticated;

-- 6) Restrição por empresa: quem tem empresas definidas só vê registros dessas empresas (registros sem empresa continuam visíveis)
create or replace function public.axis_emp_ok(d jsonb)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare u record;
begin
  select * into u from public.axis_eu();
  if u is null then return false; end if;
  if u.perfil in ('diretor', 'administrador', 'admin') or jsonb_array_length(u.empresas) = 0 then return true; end if;
  if d ? 'emp' and coalesce(d ->> 'emp', '') <> '' then return u.empresas ? (d ->> 'emp'); end if;
  return true;
end $$;
grant execute on function public.axis_emp_ok(jsonb) to authenticated;

drop policy if exists axis_registros on public.registros;
create policy axis_registros on public.registros
  for all to authenticated
  using (public.axis_pode(colecao, false) and public.axis_emp_ok(dados) and (colecao <> 'perfil' or id = auth.uid()::text))
  with check (public.axis_pode(colecao, true) and public.axis_emp_ok(dados) and (colecao <> 'perfil' or id = auth.uid()::text));
-- (a coleção "perfil" guarda a foto e as tarefas pessoais do cartão de boas-vindas: cada um vê só o seu)

-- 7) A tabela de usuários: cada um lê o próprio cadastro; criar e alterar usuários (inclusive a foto) só pelo servidor do AXIS (chave de serviço)
alter table public.usuarios enable row level security;
drop policy if exists axis_usuarios_proprio on public.usuarios;
create policy axis_usuarios_proprio on public.usuarios
  for select to authenticated
  using (id::text = auth.uid()::text or lower(email::text) = lower(auth.jwt() ->> 'email')
         or exists (select 1 from public.axis_eu() e where e.perfil in ('diretor','administrador','admin')));
