terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    # Sirve para crear archivos zip; lo usa lambda.tf para empaquetar el código.
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.0"
    }
  }
}

locals {
  localstack = "http://localhost:4566"
}

# Todo apunta a LocalStack. Las credenciales "test" son de mentira:
# LocalStack las exige pero no las comprueba.
provider "aws" {
  region     = "us-east-1"
  access_key = "test"
  secret_key = "test"

  s3_use_path_style           = true
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true

  endpoints {
    apigateway = local.localstack
    dynamodb   = local.localstack
    iam        = local.localstack
    lambda     = local.localstack
    s3         = local.localstack
    sqs        = local.localstack
  }
}
