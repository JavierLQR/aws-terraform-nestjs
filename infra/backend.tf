# Dónde guarda Terraform su state: en un bucket de S3 dentro de LocalStack, no en tu carpeta.
# Así tú y el pipeline trabajáis sobre el mismo state.
# Este bloque no admite variables: los valores van escritos tal cual.
terraform {
  backend "s3" {
    bucket       = "terraform-state"
    key          = "csv-imports/terraform.tfstate"
    region       = "us-east-1"
    use_lockfile = true # candado en S3: dos "apply" a la vez no pueden pisarse

    # LocalStack, igual que en provider.tf
    endpoints                   = { s3 = "http://localhost:4566" }
    use_path_style              = true
    access_key                  = "test"
    secret_key                  = "test"
    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_requesting_account_id  = true
  }
}
