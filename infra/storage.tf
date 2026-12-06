# Archivos: uploads/<id>.csv, lo que subes. Las filas rechazadas viven en la tabla de imports.
resource "aws_s3_bucket" "files" {
  bucket        = "csv-imports-${local.environment}"
  force_destroy = true # solo local: deja hacer "terraform destroy" con archivos dentro

  # Freno: en el workspace "default" no se despliega nada por accidente.
  lifecycle {
    precondition {
      condition     = contains(["dev", "prod"], local.environment)
      error_message = "Elige un entorno: terraform workspace select dev (o prod)."
    }
  }
}

# Los imports, con diseño de una sola tabla: cada import es una carpeta (PK = IMPORT#<id>)
# con su portada (SK = META) y sus filas rechazadas (SK = REJECTED#<línea>). Las claves se
# arman en app/src/imports/table.ts. La clave de una tabla no se puede cambiar: al pasar de
# "id" a PK y SK, Terraform la reemplaza por una nueva.
resource "aws_dynamodb_table" "imports" {
  name         = "csv-imports-${local.environment}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "PK"
  range_key    = "SK"

  # Stream: DynamoDB anota cada cambio de la tabla (INSERT, MODIFY, REMOVE) y lo guarda
  # 24 horas para que alguien lo lea. NEW_AND_OLD_IMAGES: cada aviso trae el antes y el después.
  stream_enabled   = true
  stream_view_type = "NEW_AND_OLD_IMAGES"

  attribute {
    name = "PK"
    type = "S"
  }

  attribute {
    name = "SK"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  attribute {
    name = "createdAt"
    type = "S"
  }

  attribute {
    name = "entity"
    type = "S"
  }

  # Dos índices para listar imports del más nuevo al más viejo (GET /imports): por estado, o
  # todos. Son dispersos: solo entran los items que tienen las dos claves del índice, así que
  # las filas rechazadas (sin status ni createdAt) se quedan fuera. Añadirlos no reemplaza la
  # tabla: DynamoDB los construye en caliente. Sus lecturas son eventualmente consistentes:
  # un import recién creado puede tardar un instante en aparecer.
  # ponytail: los dos concentran las escrituras en pocas particiones (4 estados, una sola para
  # "Todos"); sobra aquí, y a gran escala se reparte la clave (por ejemplo, por día)
  global_secondary_index {
    name            = "by-status"
    projection_type = "ALL"

    key_schema {
      attribute_name = "status"
      key_type       = "HASH"
    }

    key_schema {
      attribute_name = "createdAt"
      key_type       = "RANGE"
    }
  }

  global_secondary_index {
    name            = "by-date"
    projection_type = "ALL"

    key_schema {
      attribute_name = "entity"
      key_type       = "HASH"
    }

    key_schema {
      attribute_name = "createdAt"
      key_type       = "RANGE"
    }
  }
}

# Los productos importados. El sku es la clave: reimportar uno lo sobrescribe.
resource "aws_dynamodb_table" "products" {
  name         = "products-${local.environment}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "sku"

  attribute {
    name = "sku"
    type = "S"
  }
}

# Claves de idempotencia de la API: si un cliente repite la petición con la misma
# clave, recibe el mismo import en vez de crear otro. Caducan solas a las 24 horas.
resource "aws_dynamodb_table" "idempotency_keys" {
  name         = "idempotency-keys-${local.environment}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "idempotencyKey"

  attribute {
    name = "idempotencyKey"
    type = "S"
  }

  # DynamoDB borra cada registro cuando pasa la fecha guardada en expiresAt. No al instante:
  # en AWS puede tardar unos días, y mientras tanto la clave sigue valiendo.
  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }
}
