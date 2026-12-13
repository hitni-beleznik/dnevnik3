import { z } from 'zod';
import { uuid } from '../../packages/domain/write.mjs';

export const empty = { querystring:z.strictObject({}) };
export const body = schema => ({ schema:{ ...empty,body:schema } });
export const query = schema => ({ schema:{ querystring:schema } });
export const params = (keys, filters = empty.querystring) => ({
  schema:{ querystring:filters,params:z.strictObject(Object.fromEntries(keys.map(key => [key,uuid]))) },
});
export const noInput = { schema:empty };

export function enforceRouteSchemas(app) {
  app.setValidatorCompiler(({ schema }) => value => {
    const result = schema.safeParse(value);
    return result.success ? { value:result.data } : { error:result.error };
  });
  app.addHook('preValidation',async request => {
    const schema = request.routeOptions.schema?.body;
    if (schema && request.body === undefined) request.body = schema.parse(undefined);
  });
  app.addHook('onRoute',route => {
    if (!route.schema?.querystring?.safeParse ||
        (route.url.includes('/:') && !route.schema.params?.safeParse) ||
        (['POST','PUT','PATCH','DELETE'].includes(route.method) && !route.schema.body?.safeParse)) {
      throw new Error('Missing input schema for ' + route.method + ' ' + route.url);
    }
  });
}
