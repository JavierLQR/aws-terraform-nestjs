# Archivos: uploads/<id>.csv (lo que subes) y reports/<id>.json (filas rechazadas).
resource "aws_s3_bucket" "files" {
  bucket        = "csv-imports"
  force_destroy = true # solo local: deja hacer "terraform destroy" con archivos dentro
}

# Un registro por import: estado y conteos.
resource "aws_dynamodb_table" "imports" {
  name         = "imports"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "id"

  attribute {
    name = "id"
    type = "S"
  }
}

# Los productos importados. El sku es la clave: reimportar uno lo sobrescribe.
resource "aws_dynamodb_table" "products" {
  name         = "products"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "sku"

  attribute {
    name = "sku"
    type = "S"
  }
}
