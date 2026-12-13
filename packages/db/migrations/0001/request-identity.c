#include "postgres.h"

#include "access/xact.h"
#include "fmgr.h"
#include "utils/uuid.h"

PG_MODULE_MAGIC;
PG_FUNCTION_INFO_V1(bind_request_actor);
PG_FUNCTION_INFO_V1(request_generation);

static uint64 transaction_generation;
static uint64 backend_random;
static bool backend_random_initialized;
static bool actor_is_bound;
static pg_uuid_t request_actor;

static void
reset_request_actor(XactEvent event, void *arg)
{
    (void) arg;

    switch (event)
    {
        case XACT_EVENT_COMMIT:
        case XACT_EVENT_ABORT:
        case XACT_EVENT_PREPARE:
        case XACT_EVENT_PARALLEL_COMMIT:
        case XACT_EVENT_PARALLEL_ABORT:
            transaction_generation++;
            actor_is_bound = false;
            break;
        default:
            break;
    }
}

void
_PG_init(void)
{
    RegisterXactCallback(reset_request_actor, NULL);
}

Datum
bind_request_actor(PG_FUNCTION_ARGS)
{
    pg_uuid_t *actor = PG_GETARG_UUID_P(0);

    if (actor_is_bound && memcmp(&request_actor, actor, sizeof(request_actor)) != 0)
        ereport(ERROR,
                (errcode(ERRCODE_INVALID_AUTHORIZATION_SPECIFICATION),
                 errmsg("A different user is already authenticated in this transaction")));

    request_actor = *actor;
    actor_is_bound = true;
    PG_RETURN_VOID();
}

Datum
request_generation(PG_FUNCTION_ARGS)
{
    /* Preload occurs in the postmaster. Seed in the child on first use. */
    if (!backend_random_initialized)
    {
        if (!pg_strong_random(&backend_random, sizeof(backend_random)))
            elog(ERROR, "Could not initialize request identity");
        backend_random_initialized = true;
    }
    PG_RETURN_INT64((int64) (backend_random ^ transaction_generation));
}
