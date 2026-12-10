terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    # Para generar el secreto de los webhooks (webhooks.tf) sin que pase por el state.
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
  }
}

locals {
  localstack = "http://localhost:4566"

  # El entorno sale del workspace de Terraform (dev o prod): cada uno tiene su propio
  # state, y sus recursos llevan el entorno en el nombre para no pisarse.
  environment = terraform.workspace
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
    cloudwatch = local.localstack
    dynamodb   = local.localstack
    events     = local.localstack
    iam        = local.localstack
    lambda     = local.localstack
    s3         = local.localstack
    sns        = local.localstack
    sqs        = local.localstack
    ssm        = local.localstack
  }
}
