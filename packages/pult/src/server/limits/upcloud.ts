export type UpCloudCredentials = {
  login: string;
  password: string;
};

export type ParsedUpCloudBalance = {
  amount: number;
  currency: "USD";
};

export function parseUpCloudCredentials(_secret: string): UpCloudCredentials | null {
  throw new Error("UpCloud: не реализовано");
}

export function upCloudAuthorization(_credentials: UpCloudCredentials): string {
  throw new Error("UpCloud: не реализовано");
}

export function parseUpCloudAccount(_body: unknown): ParsedUpCloudBalance {
  throw new Error("UpCloud: не реализовано");
}
