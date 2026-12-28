-- CRM connectors come from a registry (packages/connector-sdk/src/registry.ts): the database no
-- longer lists the CRM kinds. The API refuses kinds it has no connector for; the database only keeps
-- the kind a short identifier.
ALTER TABLE public.integration DROP CONSTRAINT integration_kind_check;
ALTER TABLE public.integration
    ADD CONSTRAINT integration_kind_check CHECK ((kind ~ '^[a-z][a-z0-9_-]{1,31}$'::text));
