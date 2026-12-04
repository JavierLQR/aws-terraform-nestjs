# Qué versión del código se despliega: el commit cuyo zip subió el pipeline a S3.
# No tiene valor por defecto: si no la pasas con -var, Terraform te la pregunta.
variable "app_version" {
  description = "Commit del zip a desplegar (s3://csv-imports-artifacts/<commit>.zip)"
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{40}$", var.app_version))
    error_message = "Usa el commit completo, de 40 caracteres: git rev-parse <commit>"
  }
}
