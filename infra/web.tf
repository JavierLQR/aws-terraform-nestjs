# La web: la build de Next.js (web/out) servida por S3 como sitio estático, un bucket por
# entorno. En AWS real iría CloudFront delante (HTTPS, caché y el bucket privado); en
# LocalStack Hobby no está, así que el bucket se sirve directamente.
# La build la copia deploy.sh desde el almacén de artefactos; aquí solo va lo de cada entorno.

resource "aws_s3_bucket" "web" {
  bucket        = "csv-imports-web-${local.environment}"
  force_destroy = true # solo local: deja hacer "terraform destroy" con archivos dentro
}

resource "aws_s3_bucket_website_configuration" "web" {
  bucket = aws_s3_bucket.web.id

  index_document {
    suffix = "index.html"
  }

  error_document {
    key = "404.html"
  }
}

# S3 bloquea lo público por defecto. Un sitio sin CloudFront tiene que abrirse a propósito;
# por eso en producción el bucket se queda privado y lo sirve CloudFront.
resource "aws_s3_bucket_public_access_block" "web" {
  bucket = aws_s3_bucket.web.id

  block_public_acls       = false
  block_public_policy     = false
  ignore_public_acls      = false
  restrict_public_buckets = false
}

# Cualquiera puede leer los archivos de la web, y nada más.
resource "aws_s3_bucket_policy" "web" {
  bucket = aws_s3_bucket.web.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = "*"
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.web.arn}/*"
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.web]
}

# La URL de la API de este entorno: así la misma build sirve en dev y en prod.
resource "aws_s3_object" "web_config" {
  bucket        = aws_s3_bucket.web.id
  key           = "config.json"
  content       = jsonencode({ apiUrl = local.api_url })
  content_type  = "application/json"
  cache_control = "no-cache"
}
