-- Migración 0003: bytes de medios usados por sitio (#17), para la cuota en R2.
-- Se suma en cada objeto nuevo (los duplicados por SHA-256 no cuentan). Los objetos subidos antes
-- de esta migración no están contados: si hiciera falta, recalcular con la suma de `size` de R2.

ALTER TABLE sites ADD COLUMN media_bytes INTEGER NOT NULL DEFAULT 0;
