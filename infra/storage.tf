# Archivos: uploads/<id>.csv (lo que subes) y reports/<id>.json (filas rechazadas).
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

# Un registro por import: estado y conteos.
resource "aws_dynamodb_table" "imports" {
  name         = "imports-${local.environment}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "id"

  # Stream: DynamoDB anota cada cambio de la tabla (INSERT, MODIFY, REMOVE) y lo guarda
  # 24 horas para que alguien lo lea. NEW_AND_OLD_IMAGES: cada aviso trae el antes y el después.
  stream_enabled   = true
  stream_view_type = "NEW_AND_OLD_IMAGES"

  attribute {
    name = "id"
    type = "S"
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
