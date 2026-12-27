-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "VegType" AS ENUM ('veg', 'egg', 'nonveg');

-- CreateEnum
CREATE TYPE "AllergenMetadataStatus" AS ENUM ('DECLARED_PARTIAL', 'VERIFIED_FULL');

-- CreateEnum
CREATE TYPE "CartStatus" AS ENUM ('ACTIVE', 'CHECKED_OUT', 'ABANDONED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('PLACED', 'CONFIRMED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" VARCHAR(255) NOT NULL,
    "password_hash" VARCHAR(255) NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "city" VARCHAR(100),
    "diet" VARCHAR(32),
    "allergens" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "budget_limit_inr" INTEGER,
    "default_address" VARCHAR(500),
    "default_lat" DOUBLE PRECISION,
    "default_lng" DOUBLE PRECISION,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "restaurants" (
    "id" VARCHAR(16) NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "city" VARCHAR(100) NOT NULL,
    "cuisine" VARCHAR(100) NOT NULL,
    "description" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "rating" DOUBLE PRECISION NOT NULL,
    "open_hours" VARCHAR(32) NOT NULL,
    "is_open" BOOLEAN NOT NULL,
    "price_band" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "restaurants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dishes" (
    "id" VARCHAR(16) NOT NULL,
    "restaurant_id" VARCHAR(16) NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "veg_type" "VegType" NOT NULL,
    "jain_friendly" BOOLEAN NOT NULL,
    "spice_level" INTEGER NOT NULL,
    "allergens" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "ingredients_available" BOOLEAN NOT NULL DEFAULT false,
    "allergen_metadata_status" "AllergenMetadataStatus" NOT NULL DEFAULT 'DECLARED_PARTIAL',
    "price" INTEGER NOT NULL,
    "prep_minutes" INTEGER NOT NULL,
    "rating" DOUBLE PRECISION NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dishes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "carts" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "restaurant_id" VARCHAR(16),
    "status" "CartStatus" NOT NULL DEFAULT 'ACTIVE',
    "pending_confirmation_token_hash" VARCHAR(255),
    "pending_confirmation_payload_hash" VARCHAR(255),
    "pending_confirmation_budget_inr" INTEGER,
    "pending_confirmation_expires_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "carts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cart_items" (
    "id" UUID NOT NULL,
    "cart_id" UUID NOT NULL,
    "dish_id" VARCHAR(16) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cart_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "restaurant_id" VARCHAR(16) NOT NULL,
    "cart_id" UUID,
    "status" "OrderStatus" NOT NULL DEFAULT 'PLACED',
    "delivery_address" VARCHAR(500) NOT NULL,
    "delivery_lat" DOUBLE PRECISION,
    "delivery_lng" DOUBLE PRECISION,
    "subtotal_inr" INTEGER NOT NULL,
    "delivery_fee_inr" INTEGER NOT NULL,
    "tax_inr" INTEGER NOT NULL,
    "total_inr" INTEGER NOT NULL,
    "prep_minutes_max" INTEGER NOT NULL,
    "estimated_travel_minutes" INTEGER,
    "estimated_eta_minutes" INTEGER,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "confirmed_at" TIMESTAMP(3) NOT NULL,
    "status_updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_items" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "dish_id" VARCHAR(16) NOT NULL,
    "dish_name_snapshot" VARCHAR(255) NOT NULL,
    "veg_type_snapshot" "VegType" NOT NULL,
    "jain_friendly_snapshot" BOOLEAN NOT NULL,
    "allergens_snapshot" TEXT[],
    "ingredients_available_snapshot" BOOLEAN NOT NULL,
    "allergen_metadata_status_snapshot" "AllergenMetadataStatus" NOT NULL,
    "unit_price_inr" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "line_total_inr" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE INDEX "restaurants_city_is_open_cuisine_idx" ON "restaurants"("city", "is_open", "cuisine");

-- CreateIndex
CREATE INDEX "restaurants_price_band_idx" ON "restaurants"("price_band");

-- CreateIndex
CREATE INDEX "dishes_restaurant_id_veg_type_jain_friendly_price_idx" ON "dishes"("restaurant_id", "veg_type", "jain_friendly", "price");

-- CreateIndex
CREATE INDEX "dishes_spice_level_idx" ON "dishes"("spice_level");

-- CreateIndex
CREATE INDEX "dishes_allergens_idx" ON "dishes" USING GIN ("allergens");

-- CreateIndex
CREATE INDEX "carts_user_id_status_updated_at_idx" ON "carts"("user_id", "status", "updated_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "cart_items_cart_id_dish_id_key" ON "cart_items"("cart_id", "dish_id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_cart_id_key" ON "orders"("cart_id");

-- CreateIndex
CREATE INDEX "orders_user_id_created_at_idx" ON "orders"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "orders_status_idx" ON "orders"("status");

-- CreateIndex
CREATE UNIQUE INDEX "orders_user_id_idempotency_key_key" ON "orders"("user_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_restaurant_id_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "restaurants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "carts" ADD CONSTRAINT "carts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "carts" ADD CONSTRAINT "carts_restaurant_id_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "restaurants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_cart_id_fkey" FOREIGN KEY ("cart_id") REFERENCES "carts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_dish_id_fkey" FOREIGN KEY ("dish_id") REFERENCES "dishes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurant_id_fkey" FOREIGN KEY ("restaurant_id") REFERENCES "restaurants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_cart_id_fkey" FOREIGN KEY ("cart_id") REFERENCES "carts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_dish_id_fkey" FOREIGN KEY ("dish_id") REFERENCES "dishes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Partial unique index: enforce at most one ACTIVE cart per user while preserving historical carts
CREATE UNIQUE INDEX "carts_one_active_per_user_idx" ON "carts" ("user_id") WHERE "status" = 'ACTIVE';

-- Domain CHECK constraints aligned with DATASET_ANALYSIS.md and ARCHITECTURE.md
ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_price_band_check" CHECK ("price_band" BETWEEN 1 AND 4);
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_spice_level_check" CHECK ("spice_level" BETWEEN 0 AND 5);
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_price_positive_check" CHECK ("price" > 0);
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_prep_minutes_positive_check" CHECK ("prep_minutes" > 0);
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_quantity_positive_check" CHECK ("quantity" >= 1);
ALTER TABLE "orders" ADD CONSTRAINT "orders_totals_nonnegative_check" CHECK ("subtotal_inr" >= 0 AND "delivery_fee_inr" >= 0 AND "tax_inr" >= 0 AND "total_inr" >= 0);
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_quantity_positive_check" CHECK ("quantity" >= 1 AND "unit_price_inr" >= 0 AND "line_total_inr" >= 0);

