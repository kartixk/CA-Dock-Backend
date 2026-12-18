-- AlterTable
ALTER TABLE "upload_links" ADD COLUMN "for_client" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "upload_link_projects" (
    "id" UUID NOT NULL,
    "firm_id" UUID NOT NULL,
    "link_id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "upload_link_projects_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "upload_link_projects_link_id_project_id_key" ON "upload_link_projects"("link_id", "project_id");

-- CreateIndex
CREATE INDEX "upload_link_projects_project_id_idx" ON "upload_link_projects"("project_id");

-- CreateIndex
CREATE INDEX "upload_link_projects_firm_id_idx" ON "upload_link_projects"("firm_id");

-- AddForeignKey
ALTER TABLE "upload_link_projects" ADD CONSTRAINT "upload_link_projects_firm_id_fkey" FOREIGN KEY ("firm_id") REFERENCES "firms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "upload_link_projects" ADD CONSTRAINT "upload_link_projects_firm_id_link_id_fkey" FOREIGN KEY ("firm_id", "link_id") REFERENCES "upload_links"("firm_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "upload_link_projects" ADD CONSTRAINT "upload_link_projects_firm_id_project_id_fkey" FOREIGN KEY ("firm_id", "project_id") REFERENCES "projects"("firm_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION;
