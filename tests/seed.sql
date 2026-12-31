insert into public.tasks (id,user_id,name,kind,weekdays,shift_friday,deadline,reminders,active_from)
select gen_random_uuid(), u.id, v.name, v.kind, v.wd, v.fri, v.dl, v.rem::jsonb, (now() at time zone 'Europe/Brussels')::date
from auth.users u, (values
 ('Middagtaak','daily','{2,3,4,5}'::int[],false,'12:00','[{"n":30,"unit":"min"}]'),
 ('Formulier','daily','{2,3,4,5}',false,'15:00','[{"n":15,"unit":"min"}]'),
 ('Checklist','daily','{2,3,4,5}',false,'16:00','[{"n":15,"unit":"min"}]'),
 ('Dinsdagtaak','weekly','{2}',false,'15:00','[{"n":15,"unit":"min"}]'),
 ('Donderdagtaak','weekly','{4}',false,'15:00','[{"n":15,"unit":"min"}]'),
 ('Vrijdagtaak','weekly','{5}',false,'15:00','[{"n":15,"unit":"min"}]'),
 ('Maandcontrole','monthly','{}',true,'15:00','[{"n":7,"unit":"day","at":"09:00"},{"n":2,"unit":"day","at":"09:00"},{"n":0,"unit":"day","at":"09:00"}]')
) v(name,kind,wd,fri,dl,rem)
where not exists (select 1 from public.tasks t where t.user_id=u.id);
