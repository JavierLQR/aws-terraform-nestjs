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
