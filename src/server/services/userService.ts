import { PrismaClient, Prisma } from "@prisma/client";
import * as yup from "yup";
import bcrypt from "bcryptjs";
import prisma from "../../../prisma/prismaClient";

const accountSchema = yup
  .object()
  .shape({
    email: yup.string().email().required(),
    password: yup.string().required(),
  })
  .unknown(true);

const userSchema = yup
  .object()
  .shape({
    email: yup.string().email().required(),
    name: yup.string().optional(),
  })
  .unknown(true);

type ClerkUserData = {
  email: string;
  username: string;
  clerkUserId: string;
};

type RegisterInput = {
  email: string;
  password: string;
  name: string;
};

export const loginUser = async (data: any) => {
  const email = data["email"];
  const account = await prisma.account.findUnique({
    where: {
      providerAccountId: email,
      providerType: "local",
    },
  });
  if (!account) {
    throw new Error("No account found with this email address.");
  }
  const isValidPassword = await bcrypt.compare(
    data.password,
    account.password || ""
  );

  if (!isValidPassword) {
    throw new Error("Invalid password.");
  }

  return account;
};

const idSchema = yup.number().positive().integer().required();

export const getUserById = async (id: number) => {
  try {
    await idSchema.validate(id);

    return await prisma.user.findUnique({
      where: { id },
      include: {
        account: true,
        characters: true,
      },
    });
  } catch (error) {
    if (error instanceof yup.ValidationError) {
      throw new Error(`Validation error: ${error.message}`);
    }
    throw new Error("An unexpected error occurred.");
  }
};

export const createUserFromClerk = async (data: any) => {
  try {
    await userSchema.validate(data);

    const existingUser = await prisma.user.findUnique({
      where: { clerkUserId: data.clerkUserId },
    });

    if (existingUser) {
      return existingUser;
    }
    const name = data.username || "Default Name";

    const createdUser = await prisma.user.create({
      data: {
        email: data.email,
        name: data.name,
        clerkUserId: data.clerkUserId,
      },
    });
    return createdUser;
  } catch (error: any) {
    console.error(
      "Error in createUserFromClerk:",
      JSON.stringify({
        errorMessage: error.message,
        errorStack: error.stack,
        errorDetails: error,
      })
    );

    if (error instanceof yup.ValidationError) {
      console.error("Validation error:", error);
    } else if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      console.error("Unique constraint violation:", error);
    } else {
      console.error("Prisma client error:", error);
    }
    throw error;
  }
};

export const updateUserFromClerk = async (clerkUserId: string, data: any) => {
  try {
    const updatedUser = await prisma.user.update({
      where: { clerkUserId },
      data,
    });

    return updatedUser;
  } catch (error) {
    if (error instanceof yup.ValidationError) {
      console.error(`Validation error: ${error.message}`, error);
    } else if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      console.error("This email is already in use.", error);
    } else {
      console.error(
        "An unexpected error occurred in updateUserFromClerk:",
        error
      );
    }
    throw error;
  }
};
