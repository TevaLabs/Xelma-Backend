import { PrismaClient } from '@prisma/client';
import { seedDevelopmentData } from '../src/db/seed';

const prisma = new PrismaClient();

async function main() {
    console.log('🌱 Starting seed...');

    const summary = await seedDevelopmentData(prisma);

    console.log(
        `Seed complete: ${summary.inserted} created, ${summary.updated} updated, ` +
        `${summary.skipped} skipped (already existed).`,
    );
}

main()
    .catch((e) => {
        console.error(e);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
