import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

import { IMPORT_STATUSES } from './table';

const LIMIT = 'limit debe ser un entero entre 1 y 100';

/** Los parámetros de una página: cuántos items (limit) y desde dónde seguir (cursor). */
export class PageQuery {
  // En la URL todo llega como texto: Type lo convierte en número antes de validarlo.
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: LIMIT })
  @Min(1, { message: LIMIT })
  @Max(100, { message: LIMIT })
  limit?: number;

  @IsOptional()
  @IsString({ message: 'cursor debe ser texto' })
  cursor?: string;
}

/** GET /imports: una página y, si se quiere, solo los imports de un estado. */
export class ListImportsQuery extends PageQuery {
  @IsOptional()
  @IsIn(IMPORT_STATUSES, {
    message: `status debe ser uno de: ${IMPORT_STATUSES.join(', ')}`,
  })
  status?: string;
}
