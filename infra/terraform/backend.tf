terraform {
  backend "s3" {
    bucket         = "mallchain-terraform-state"
    key            = "infra/terraform/terraform.tfstate"
    region         = "eu-west-1"
    dynamodb_table = "mallchain-terraform-lock"
    encrypt        = true
  }
}
