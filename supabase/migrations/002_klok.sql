-- Elke minuut de meldingenserver wekken, en 's nachts opruimen.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('werkplanner-elke-minuut', '* * * * *', 'select private.tick()');
select cron.schedule('werkplanner-opruimen', '17 2 * * *', 'select private.cleanup()');
